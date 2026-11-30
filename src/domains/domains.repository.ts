import { Injectable } from '@nestjs/common';
import { DbService } from '../common/services/db.service';
import { LoggerService } from '../common/services/logger.service';
import { RepositoryResponse } from '../common/types/interfaces';
import { success, failure } from '../common/helpers/repository-helpers';

export type DomainStatus = 'pending_dns' | 'issuing' | 'active' | 'failed';

export interface CustomDomainRow {
  id: string;
  crux_id: string;
  author_id: string;
  hostname: string;
  status: DomainStatus;
  token: string;
  tenant_id: string | null;
  error: string | null;
  created: Date;
  updated: Date;
  deleted: Date | null;
}

@Injectable()
export class DomainsRepository {
  private readonly logger: LoggerService;
  private static readonly TABLE = 'custom_domains';
  constructor(
    private readonly dbService: DbService,
    loggerService: LoggerService,
  ) {
    this.logger = loggerService.createChildLogger('DomainsRepository');
  }

  async create(
    row: Pick<CustomDomainRow, 'crux_id' | 'author_id' | 'hostname' | 'token'>,
  ): Promise<RepositoryResponse<CustomDomainRow>> {
    try {
      const [data] = await this.dbService
        .query()
        .from(DomainsRepository.TABLE)
        .insert(row)
        .returning('*');
      return success(data as CustomDomainRow);
    } catch (error) {
      this.logger.error('create failed', error as Error);
      return failure(error);
    }
  }

  async findById(
    id: string,
  ): Promise<RepositoryResponse<CustomDomainRow | undefined>> {
    try {
      const data = await this.dbService
        .query()
        .from<CustomDomainRow>(DomainsRepository.TABLE)
        .where('id', id)
        .whereNull('deleted')
        .first();
      return success(data);
    } catch (error) {
      this.logger.error('findById failed', error as Error);
      return failure(error);
    }
  }

  /** The live (issuing/active) row for a hostname — the one that owns it. */
  async findLiveByHostname(
    hostname: string,
  ): Promise<RepositoryResponse<CustomDomainRow | undefined>> {
    try {
      const data = await this.dbService
        .query()
        .from<CustomDomainRow>(DomainsRepository.TABLE)
        .where('hostname', hostname)
        .whereIn('status', ['issuing', 'active'])
        .whereNull('deleted')
        .first();
      return success(data);
    } catch (error) {
      this.logger.error('findLiveByHostname failed', error as Error);
      return failure(error);
    }
  }

  /** Hostnames with a live row (any status) — what the edge is allowed to serve. */
  async findOpenHostnames(): Promise<RepositoryResponse<string[]>> {
    try {
      const data = await this.dbService
        .query()
        .from<CustomDomainRow>(DomainsRepository.TABLE)
        .whereNull('deleted')
        .select('hostname');
      return success(data.map((r) => r.hostname.toLowerCase()));
    } catch (error) {
      this.logger.error('findOpenHostnames failed', error as Error);
      return failure(error);
    }
  }

  /** Release pending_dns / failed claims older than `days` (soft delete). */
  async expirePending(days: number): Promise<RepositoryResponse<number>> {
    try {
      const n = await this.dbService
        .query()
        .from(DomainsRepository.TABLE)
        .whereIn('status', ['pending_dns', 'failed'])
        .whereNull('deleted')
        .where('updated', '<', new Date(Date.now() - days * 86_400_000))
        .update({ deleted: new Date(), updated: new Date() });
      return success(n);
    } catch (error) {
      this.logger.error('expirePending failed', error as Error);
      return failure(error);
    }
  }

  /** Any live row for a hostname, live connection first (used by resolve). */
  async findByHostname(
    hostname: string,
  ): Promise<RepositoryResponse<CustomDomainRow | undefined>> {
    try {
      const data = await this.dbService
        .query()
        .from<CustomDomainRow>(DomainsRepository.TABLE)
        .where('hostname', hostname)
        .whereNull('deleted')
        .orderByRaw(
          `CASE status WHEN 'active' THEN 0 WHEN 'issuing' THEN 1 ELSE 2 END`,
        )
        .first();
      return success(data);
    } catch (error) {
      this.logger.error('findByHostname failed', error as Error);
      return failure(error);
    }
  }

  async findByCrux(
    cruxId: string,
  ): Promise<RepositoryResponse<CustomDomainRow[]>> {
    try {
      const data = await this.dbService
        .query()
        .from<CustomDomainRow>(DomainsRepository.TABLE)
        .where('crux_id', cruxId)
        .whereNull('deleted')
        .orderBy('created', 'asc');
      return success(data);
    } catch (error) {
      this.logger.error('findByCrux failed', error as Error);
      return failure(error);
    }
  }

  async findIssuing(): Promise<RepositoryResponse<CustomDomainRow[]>> {
    try {
      const data = await this.dbService
        .query()
        .from<CustomDomainRow>(DomainsRepository.TABLE)
        .where('status', 'issuing')
        .whereNull('deleted');
      return success(data);
    } catch (error) {
      this.logger.error('findIssuing failed', error as Error);
      return failure(error);
    }
  }

  async update(
    id: string,
    patch: Partial<CustomDomainRow>,
  ): Promise<RepositoryResponse<CustomDomainRow>> {
    try {
      const [data] = await this.dbService
        .query()
        .from(DomainsRepository.TABLE)
        .where('id', id)
        .update({ ...patch, updated: new Date() })
        .returning('*');
      return success(data as CustomDomainRow);
    } catch (error) {
      this.logger.error('update failed', error as Error);
      return failure(error);
    }
  }

  /** A delayed CDN acknowledgement must not clear a newer publication's pending work. */
  async finishPublicationCheck(
    id: string,
    cruxId: string,
    storageId: string,
    change: { status?: DomainStatus; error?: string | null },
  ): Promise<RepositoryResponse<CustomDomainRow | undefined>> {
    try {
      const data = await this.dbService.query().transaction(async (trx) => {
        const crux = await trx('cruxes')
          .where({ id: cruxId })
          .whereNull('deleted')
          .forUpdate()
          .first();
        const current =
          crux?.meta?.publishStorageId === storageId &&
          !crux?.meta?.publicationRemoving;
        const [row] = await trx('custom_domains')
          .where({ id, crux_id: cruxId })
          .whereNull('deleted')
          .update({
            ...(current
              ? change
              : {
                  status: 'issuing',
                  error: 'Publication changed; origin update pending',
                }),
            updated: new Date(),
          })
          .returning('*');
        return row;
      });
      return success(data);
    } catch (error) {
      return failure(error);
    }
  }

  /**
   * Is the crux live, and under which publish layout? Read from cruxes.meta so
   * the edge can be told where the files are without a module cycle.
   */
  async publishState(cruxId: string): Promise<
    RepositoryResponse<
      | {
          published: boolean;
          layout: string | null;
          storageId?: string;
          removing?: boolean;
        }
      | undefined
    >
  > {
    try {
      const row = (await this.dbService
        .query()
        .from('cruxes')
        .select('meta')
        .where('id', cruxId)
        .whereNull('deleted')
        .first()) as { meta?: Record<string, unknown> | null } | undefined;
      if (!row) return success(undefined);
      const meta = row.meta ?? {};
      // Rows written before 2026-09-06 carry snake_case keys inside meta
      // (the write path recursed); the migration fixes them, this tolerates them.
      const publishedAt = meta.publishedAt ?? meta.published_at;
      const layout = meta.publishLayout ?? meta.publish_layout;
      return success({
        published: !!publishedAt,
        ...(meta.publicationRemoving ? { removing: true } : {}),
        ...(typeof meta.publishStorageId === 'string'
          ? { storageId: meta.publishStorageId }
          : {}),
        layout: typeof layout === 'string' ? layout : null,
      });
    } catch (error) {
      this.logger.error('publishState failed', error as Error);
      return failure(error);
    }
  }

  /** Canonical Garden page for a published creation, independent of its content origin. */
  async publishedPage(
    cruxId: string,
  ): Promise<
    RepositoryResponse<
      { username: string; slug: string; title: string | null } | undefined
    >
  > {
    try {
      const row = await this.dbService
        .query()
        .from('cruxes as c')
        .join('authors as a', 'a.id', 'c.author_id')
        .select('a.username', 'c.slug', 'c.title')
        .where('c.id', cruxId)
        .whereNull('c.deleted')
        .whereNull('a.deleted')
        .first();
      return success(row);
    } catch (error) {
      this.logger.error('publishedPage failed', error as Error);
      return failure(error);
    }
  }

  /** Domains an author has connected right now — pending, issuing or active; deleted rows do not count. */
  async countOpenByAuthor(
    authorId: string,
  ): Promise<RepositoryResponse<number>> {
    try {
      const row = (await this.dbService
        .query()
        .from(DomainsRepository.TABLE)
        .where('author_id', authorId)
        .whereIn('status', ['pending_dns', 'issuing', 'active'])
        .whereNull('deleted')
        .count({ n: '*' })
        .first()) as { n: string | number } | undefined;
      return success(Number(row?.n ?? 0));
    } catch (error) {
      this.logger.error('countOpenByAuthor failed', error as Error);
      return failure(error);
    }
  }

  async authorForCrux(
    cruxId: string,
  ): Promise<RepositoryResponse<string | undefined>> {
    try {
      const row = await this.dbService
        .query()
        .from('cruxes')
        .select('author_id')
        .where('id', cruxId)
        .first();
      return success((row as { author_id: string } | undefined)?.author_id);
    } catch (error) {
      this.logger.error('authorForCrux failed', error as Error);
      return failure(error);
    }
  }

  /** Soft-deleted rows whose tenant still exists at the edge — the sweep finishes their delete. */
  async findDeletedWithTenant(): Promise<
    RepositoryResponse<CustomDomainRow[]>
  > {
    try {
      const data = await this.dbService
        .query()
        .from<CustomDomainRow>(DomainsRepository.TABLE)
        .whereNotNull('deleted')
        .whereNotNull('tenant_id')
        .orderBy('deleted', 'asc')
        .limit(50);
      return success(data);
    } catch (error) {
      this.logger.error('findDeletedWithTenant failed', error as Error);
      return failure(error);
    }
  }

  /**
   * The most recent row this author had for a hostname, deleted or not — so a
   * hostname connected before can come back with its token (the TXT record
   * they already created still verifies) and its tenant.
   */
  async findLatestByHostnameForAuthor(
    hostname: string,
    authorId: string,
  ): Promise<RepositoryResponse<CustomDomainRow | undefined>> {
    try {
      const data = await this.dbService
        .query()
        .from<CustomDomainRow>(DomainsRepository.TABLE)
        .where({ hostname, author_id: authorId })
        .orderBy('updated', 'desc')
        .first();
      return success(data);
    } catch (error) {
      this.logger.error('findLatestByHostnameForAuthor failed', error as Error);
      return failure(error);
    }
  }

  /** Bring a soft-deleted row back, pointed at a crux, as pending_dns. */
  async revive(
    id: string,
    cruxId: string,
  ): Promise<RepositoryResponse<CustomDomainRow | undefined>> {
    try {
      const [data] = await this.dbService
        .query()
        .from(DomainsRepository.TABLE)
        .where('id', id)
        .update({
          crux_id: cruxId,
          status: 'pending_dns',
          error: null,
          deleted: null,
          updated: new Date(),
        })
        .returning('*');
      return success(data as CustomDomainRow | undefined);
    } catch (error) {
      this.logger.error('revive failed', error as Error);
      return failure(error);
    }
  }

  /** Soft delete, like every other table; the live-hostname index ignores deleted rows. */
  async remove(id: string): Promise<RepositoryResponse<void>> {
    try {
      await this.dbService
        .query()
        .from(DomainsRepository.TABLE)
        .where('id', id)
        .update({ deleted: new Date(), updated: new Date() });
      return success(undefined);
    } catch (error) {
      this.logger.error('remove failed', error as Error);
      return failure(error);
    }
  }
}
