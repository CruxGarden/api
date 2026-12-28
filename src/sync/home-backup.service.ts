import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuthorService } from '../author/author.service';
import { LoggerService } from '../common/services/logger.service';
import { StoreService } from '../common/services/store.service';
import type { RepositoryResponse } from '../common/types/interfaces';
import { LimitsService } from '../usage/limits.service';
import { UsageService } from '../usage/usage.service';
import {
  SyncRepository,
  type SyncHead,
  type SyncUpload,
} from './sync.repository';
import { SyncService } from './sync.service';

export const MAX_HOME_OBJECT = 5 * 1024 * 1024;
const validId = (id: unknown): id is string =>
  typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);

function value<T>(reply: RepositoryResponse<T>): T {
  if (reply.error)
    throw new ServiceUnavailableException('Home backup metadata unavailable');
  return reply.data;
}

function prefix(head: SyncHead) {
  return `sync/${head.account_id}/home/${head.revision_id}/`;
}

/** One generation and one aggregate usage meter per account. Each stored
 * object has its own immutable revision. Only the client knows which opaque
 * IDs are referenced, so even unpublished bytes count until explicit clear. */
@Injectable()
export class HomeBackupService {
  private readonly bucket =
    process.env.AWS_S3_SYNC_BUCKET || 'sync.crux.garden';
  private readonly logger: LoggerService;
  constructor(
    private readonly sync: SyncService,
    private readonly repo: SyncRepository,
    private readonly store: StoreService,
    private readonly usage: UsageService,
    private readonly limits: LimitsService,
    private readonly authors: AuthorService,
    logger: LoggerService,
  ) {
    this.logger = logger.createChildLogger('HomeBackupService');
  }

  private async author(account: string) {
    try {
      return (await this.authors.findByAccountId(account)).id;
    } catch (error) {
      if (error instanceof NotFoundException) return null;
      throw error;
    }
  }

  private async active(account: string) {
    const head = value(await this.repo.head(account, 'home', 'home'));
    if (head?.status === 'deleting')
      throw new ConflictException(
        'Finish clearing Home backups before trying again',
      );
    return head?.status === 'active' ? head : null;
  }

  async missing(account: string, ids: string[]) {
    if (!Array.isArray(ids) || ids.length > 256 || !ids.every(validId))
      throw new BadRequestException('Supply at most 256 Home object IDs');
    return this.sync.locked(account, async () => {
      await this.active(account);
      const stored = new Set(
        value(await this.repo.existingHomeObjects(account, ids)),
      );
      return { missing: ids.filter((id) => !stored.has(id)) };
    });
  }

  async put(account: string, id: string, data: Buffer) {
    if (
      !validId(id) ||
      !Buffer.isBuffer(data) ||
      !data.length ||
      data.length > MAX_HOME_OBJECT
    )
      throw new BadRequestException(
        'Supply a valid Home object ID and up to 5 MiB of ciphertext',
      );
    await this.sync.cleanupRetired(account);
    const revision = randomUUID();
    const intent = await this.sync.locked(account, async () => {
      let head = await this.active(account);
      await this.limits.assertNotSuspended(account);
      if (value(await this.repo.homeObject(account, id))) return null;
      const uploads = value(await this.repo.uploads(account));
      if (uploads.filter((u) => u.state === 'uploading').length >= 2)
        throw new ConflictException(
          'Two uploads are pending. Finish or reconcile them first.',
        );
      await this.limits.assertStorage(
        await this.author(account),
        account,
        data.length,
        0,
        'Home backup',
      );
      if (!head) {
        head = {
          account_id: account,
          kind: 'home',
          object_id: 'home',
          revision_id: randomUUID(),
          status: 'active',
          size: 0,
          storage_path: null,
          slug: null,
          title: 'Home backup',
          updated_at: new Date(),
        };
        value(await this.repo.save(head));
      }
      const upload: SyncUpload = {
        account_id: account,
        kind: 'home',
        object_id: id,
        revision_id: revision,
        state: 'uploading',
        storage_path: prefix(head) + revision,
      };
      value(await this.repo.stage(upload));
      return upload;
    });
    if (!intent) return { id };

    // No transaction during PUT. A failed response does not prove the
    // provider stopped writing. Keep its intent for offline reconciliation.
    try {
      await this.store.upload({
        namespace: this.bucket,
        path: intent.storage_path,
        data,
        contentType: 'application/octet-stream',
      });
    } catch {
      this.logger.error('Home object upload outcome uncertain', undefined, {
        accountId: account,
        revisionId: revision,
      });
      throw new ServiceUnavailableException(
        'Home backup upload could not be confirmed',
      );
    }

    let committed: boolean;
    try {
      committed = await this.sync.locked(account, async () => {
        const head = await this.active(account);
        if (!head || prefix(head) + revision !== intent.storage_path)
          throw new ConflictException(
            'The Home backup was cleared during upload',
          );
        // Two nonces may produce different ciphertext for the same client
        // key. Keep only the first committed object, even across API nodes.
        if (value(await this.repo.homeObject(account, id))) {
          value(await this.repo.setUploadState(revision, 'retired'));
          return false;
        }
        await this.limits.assertStorage(
          await this.author(account),
          account,
          data.length,
          0,
          'Home backup',
        );
        value(
          await this.repo.commitHomeObject({
            account_id: account,
            object_id: id,
            revision_id: revision,
            size: data.length,
            published_at: null,
          }),
        );
        const size = Number(head.size) + data.length;
        value(await this.repo.save({ ...head, size, updated_at: new Date() }));
        await this.usage.recordSyncObject(
          account,
          'home',
          'home',
          size,
          head.title,
        );
        await this.usage.recordTransfer(account, data.length, 0);
        return true;
      });
    } catch (error) {
      // A dropped COMMIT response is ambiguous. Never delete the winner.
      committed = await this.repo.forAccount(account, async () => {
        const current = value(await this.repo.homeObject(account, id));
        if (current?.revision_id === revision) return true;
        value(await this.repo.setUploadState(revision, 'retired'));
        return false;
      });
      if (!committed) {
        await this.sync.cleanupRetired(account);
        throw error;
      }
    }
    if (committed) void this.sync.notifyAfterPush(account);
    else await this.sync.cleanupRetired(account);
    return { id };
  }

  async get(account: string, id: string) {
    if (!validId(id)) throw new BadRequestException('Invalid Home object ID');
    const { head, object } = await this.sync.locked(account, async () => {
      const head = await this.active(account);
      const object = value(await this.repo.homeObject(account, id));
      if (!head || !object)
        throw new NotFoundException('Home object not found');
      return { head, object };
    });
    let data: Buffer;
    try {
      const reply = await this.store.download({
        namespace: this.bucket,
        path: prefix(head) + object.revision_id,
        maxBytes: MAX_HOME_OBJECT,
      });
      data = reply.data;
      if (data.length !== object.size) throw new Error('Size mismatch');
    } catch {
      throw new ServiceUnavailableException('Saved Home object is unavailable');
    }
    await this.sync.locked(account, async () => {
      if ((await this.active(account))?.revision_id !== head.revision_id)
        throw new NotFoundException('Home object was removed');
      await this.usage.recordTransfer(account, 0, data.length);
    });
    return data;
  }

  async publish(account: string, id: string) {
    if (!validId(id)) throw new BadRequestException('Invalid Home object ID');
    return this.sync.locked(account, async () => {
      await this.active(account);
      await this.limits.assertNotSuspended(account);
      const root = value(await this.repo.homeObject(account, id));
      if (!root)
        throw new NotFoundException(
          'Upload the encrypted root before publishing',
        );
      const at = root.published_at ?? new Date();
      if (!root.published_at)
        value(await this.repo.publishHomeObject(account, id, at));
      return { id, createdAt: at.toISOString() };
    });
  }

  // Use the same meter as upload admission, including for accounts without
  // a publishing profile. No snapshot IDs or site details leave this route.
  async allowance(account: string) {
    return this.sync.locked(account, async () => {
      const head = await this.active(account);
      const meter = await this.limits.storageUsage(
        await this.author(account),
        account,
      );
      return {
        planId: meter.plan.id,
        planName: meter.plan.name,
        storageBytes: Number(head?.size ?? 0),
        usedBytes: meter.storageBytes,
        limitBytes: meter.plan.storageBytes,
        hardLimitBytes: meter.hardLimitBytes,
        publishedBytes: meter.publishedBytes,
        publishedTransferBytes: meter.publishedTransferBytes,
        transferBytes: meter.transferBytes,
        transferLimitBytes: meter.plan.bandwidthBytesPerPeriod,
      };
    });
  }

  async list(account: string, cursor?: string) {
    if (cursor !== undefined && !validId(cursor))
      throw new BadRequestException('Invalid snapshot cursor');
    return this.sync.locked(account, async () => {
      const head = await this.active(account);
      const { plan, storageBytes } = await this.limits.storageUsage(
        await this.author(account),
        account,
      );
      const before =
        cursor && value(await this.repo.homeObject(account, cursor));
      if (cursor && !before?.published_at)
        throw new NotFoundException('Snapshot cursor not found');
      const roots = value(await this.repo.homeSnapshots(account, before));
      return {
        ...(roots.length > 100 ? { nextCursor: roots[99].object_id } : {}),
        snapshots: roots.slice(0, 100).map((row) => ({
          id: row.object_id,
          createdAt: row.published_at.toISOString(),
        })),
        storageBytes: Number(head?.size ?? 0),
        limitBytes: plan.storageBytes,
        usedBytes: storageBytes,
      };
    });
  }

  async clear(account: string) {
    const fence = await this.sync.locked(account, async () => {
      const head = value(await this.repo.head(account, 'home', 'home'));
      if (!head || head.status === 'deleted') return null;
      if (
        value(await this.repo.uploads(account)).some(
          (u) => u.kind === 'home' && u.state === 'uploading',
        )
      )
        throw new ConflictException(
          'Finish or reconcile pending Home uploads before clearing backups',
        );
      value(await this.repo.save({ ...head, status: 'deleting' }));
      return head;
    });
    if (!fence) return;
    // Delete only this generation. A delayed duplicate clear must never
    // erase a later generation, even if both callers saw the same fence.
    try {
      await this.store.deleteByPrefix({
        namespace: this.bucket,
        prefix: prefix(fence),
      });
    } catch {
      throw new ServiceUnavailableException(
        'Could not finish clearing Home backups. Retry clearing.',
      );
    }
    await this.sync.locked(account, async () => {
      const head = value(await this.repo.head(account, 'home', 'home'));
      if (head?.revision_id !== fence.revision_id || head.status !== 'deleting')
        return;
      value(await this.repo.clearHomeObjects(account));
      value(
        await this.repo.save({
          ...head,
          status: 'deleted',
          size: 0,
          updated_at: new Date(),
        }),
      );
      await this.usage.clearSyncObject(account, 'home', 'home');
    });
  }
}
