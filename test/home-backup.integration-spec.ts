import { up as createBackupTable } from '../db/migrations/20261223000000_home_backup_objects';
import { execFile } from 'node:child_process';
import { HostedCheckoutFixture } from './support/hosted-checkout';
import { BillingController } from '../src/billing/billing.controller';
import { BillingRepository } from '../src/billing/billing.repository';
import { BillingService } from '../src/billing/billing.service';
import { InferenceController } from '../src/inference/inference.controller';
import { InferenceService } from '../src/inference/inference.service';
import { InferenceRepository } from '../src/inference/inference.repository';
import { IncludedImageService } from '../src/inference/image.service';
import { cost, SONNET } from '../src/inference/policy';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ForbiddenException,
  INestApplication,
  NotFoundException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import * as jwt from 'jsonwebtoken';
import * as request from 'supertest';
import { postgresFixture } from './support/postgres';
import { DbService } from '../src/common/services/db.service';
import { LoggerService } from '../src/common/services/logger.service';
import { StoreService } from '../src/common/services/store.service';
import { SyncAccountCleanup } from '../src/sync/sync-account-cleanup';
import { SyncUploadRecovery } from '../src/sync/sync-upload-recovery';
import { SyncRepository } from '../src/sync/sync.repository';
import { SyncService } from '../src/sync/sync.service';
import { HomeBackupController } from '../src/sync/home-backup.controller';
import {
  HomeBackupService,
  MAX_HOME_OBJECT,
} from '../src/sync/home-backup.service';
import { UsageRepository } from '../src/usage/usage.repository';
import { UsageService } from '../src/usage/usage.service';
import { LimitsService } from '../src/usage/limits.service';
import { billingPeriod } from '../src/usage/plans';

const id = (n: number) => n.toString(16).padStart(64, '0');
const rootId = id(1);
const chunk = id(2);
const bytes = Buffer.from([0, 128, 255, 16]);
const GB = 1024 ** 3;

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe('Hosted Home backup ownership', () => {
  const env = { ...process.env };
  const account = randomUUID(),
    other = randomUUID(),
    home = randomUUID(),
    author = randomUUID();
  const logger = new LoggerService();
  const authors = {
    findByAccountId: async (accountId: string) => {
      if (accountId === account) return { id: author };
      throw new NotFoundException('No author');
    },
  };
  let plan: string, suspended: boolean;
  const billing = {
    planIdFor: async () => plan,
    assertNotSuspended: async () => {
      if (suspended) throw new ForbiddenException();
    },
  };
  let fixture: Awaited<ReturnType<typeof postgresFixture>>;
  let directory: string;
  let app: INestApplication;
  let store: StoreService;
  let usage: UsageService;
  let sync: SyncService;
  let repo: SyncRepository;
  let owner: HomeBackupService;
  const db = () => fixture.db.query();
  const token = (id = account) =>
    'Bearer ' + jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '5m' });
  function service(payment?: BillingService) {
    const limits = new LimitsService(usage, payment ?? (billing as never));
    const repository = new SyncRepository(fixture.db, logger);
    const zip = new SyncService(
      store,
      logger,
      usage,
      limits,
      authors as never,
      { afterWrite: async () => undefined } as never,
      repository,
    );
    return {
      zip,
      backup: new HomeBackupService(
        zip,
        repository,
        store,
        usage,
        limits,
        authors as never,
        logger,
      ),
      repository,
    };
  }
  beforeAll(async () => {
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    process.env.AWS_S3_SYNC_BUCKET = 'test-home-backups';
    process.env.JWT_SECRET = randomUUID();
    fixture = await postgresFixture();
    await db()('homes').insert({
      id: home,
      name: 'Fixture',
      type: 'home',
      kind: 'garden',
      primary: true,
    });
    await db()('accounts').insert(
      [account, other].map((id, i) => ({
        id,
        home_id: home,
        email: `test${i}@example.test`,
        role: 'author',
      })),
    );
    await db()('authors').insert({
      id: author,
      account_id: account,
      home_id: home,
      username: 'test-home',
      display_name: 'Test Home',
    });
  }, 60_000);
  beforeEach(async () => {
    plan = 'free';
    suspended = false;
    for (const table of [
      'home_backup_objects',
      'sync_heads',
      'sync_uploads',
      'sync_account_state',
      'sync_recoveries',
      'usage_sync_objects',
      'usage_sync_daily',
      'billing_notifications',
      'billing_delivery_failures',
      'billing_checkout_attempts',
      'billing_events',
      'subscriptions',
      'billing_account_state',
    ])
      await db()(table).delete();
    directory = await mkdtemp(join(tmpdir(), 'home-backup-fixture-'));
    process.env.LOCAL_STORE_DIR = directory;
    store = new StoreService(logger);
    usage = new UsageService(new UsageRepository(fixture.db, logger), logger);
    ({ zip: sync, backup: owner, repository: repo } = service());
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await app?.close();
    app = undefined;
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  afterAll(async () => {
    await fixture?.close();
    process.env = { ...env };
  });

  it('keeps backup metadata private even with hosted default grants', async () => {
    await db().transaction(async (trx) => {
      // Re-run the migration in an isolated schema with PostgREST-style roles.
      await trx.raw(`
        CREATE ROLE anon;
        CREATE ROLE authenticated;
        CREATE SCHEMA hosted;
        SET LOCAL search_path TO hosted, public;
        ALTER DEFAULT PRIVILEGES IN SCHEMA hosted GRANT ALL ON TABLES TO anon, authenticated;
      `);
      await createBackupTable(trx);
      const result = await trx.raw(`
        SELECT relrowsecurity AS protected,
          (SELECT count(*)::int FROM information_schema.role_table_grants
           WHERE table_schema = 'hosted' AND table_name = 'home_backup_objects'
             AND grantee IN ('PUBLIC', 'anon', 'authenticated')) AS grants
        FROM pg_class WHERE oid = 'hosted.home_backup_objects'::regclass
      `);
      expect(result.rows).toEqual([{ protected: true, grants: 0 }]);
      await trx.rollback();
    });
  });

  async function http(payment?: BillingService, ai?: InferenceService) {
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60000, limit: 100 }])],
      controllers: [
        HomeBackupController,
        ...(payment ? [BillingController, InferenceController] : []),
      ],
      providers: [
        ...(payment
          ? [
              { provide: BillingService, useValue: payment },
              { provide: InferenceService, useValue: ai },
              { provide: IncludedImageService, useValue: {} },
            ]
          : []),
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: HomeBackupService, useValue: owner },
        { provide: LoggerService, useValue: logger },
        { provide: DbService, useValue: { query: db } },
      ],
    }).compile();
    app = module.createNestApplication();
    await app.init();
    return request(app.getHttpServer());
  }

  it('requires a real signed account, scopes missing and recovery, publishes only a committed root once and keeps ZIP usage separate', async () => {
    const web = await http();
    const objects = '/home-backups/objects/';
    const snapshots = '/home-backups/snapshots';
    const missing = '/home-backups/missing';
    const auth = token();
    process.env.NURSERY_MODE = 'true';
    try {
      await web.get(snapshots).expect(401);
    } finally {
      process.env.NURSERY_MODE = 'false';
    }
    await web.delete('/home-backups').expect(401);
    await web
      .put(objects + chunk)
      .set('Authorization', token(randomUUID()))
      .attach('file', bytes, 'blob')
      .expect(401);
    await web
      .post(snapshots)
      .set('Authorization', auth)
      .send({ id: rootId })
      .expect(404);
    await sync.pushGarden(account, Buffer.from('zip'));
    await web
      .put(objects + chunk)
      .set('Authorization', auth)
      .attach('file', bytes, 'blob')
      .expect('X-RateLimit-Limit', '600')
      .expect(200, { id: chunk });
    await web
      .put(objects + chunk)
      .set('Authorization', auth)
      .attach('file', Buffer.from('different nonce'), 'blob')
      .expect(200, { id: chunk });
    await web.get(snapshots).set('Authorization', auth).expect(200, {
      snapshots: [],
      storageBytes: 4,
      usedBytes: 7,
      limitBytes: GB,
    });
    await web
      .post(missing)
      .set('Authorization', auth)
      .send({ ids: [chunk, rootId] })
      .expect('X-RateLimit-Limit', '100')
      .expect(200, { missing: [rootId] });
    await web
      .post(missing)
      .set('Authorization', token(other))
      .send({ ids: [chunk] })
      .expect(200, { missing: [chunk] });
    await web
      .get(objects + chunk)
      .set('Authorization', token(other))
      .expect(404);
    await web
      .put(objects + rootId)
      .set('Authorization', auth)
      .attach('file', Buffer.from('root'), 'blob')
      .expect(200);
    const published = await web
      .post(snapshots)
      .set('Authorization', auth)
      .send({ id: rootId })
      .expect(200);
    expect(published.body).toEqual({
      id: rootId,
      createdAt: expect.any(String),
    });
    await web
      .post(snapshots)
      .set('Authorization', auth)
      .send({ id: rootId })
      .expect(200, published.body);
    const download = await web
      .get(objects + chunk)
      .set('Authorization', auth)
      .expect('X-RateLimit-Limit', '600')
      .expect('Content-Type', 'application/octet-stream')
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    expect(download.body).toEqual(bytes);
    expect(await service().backup.list(account)).toEqual({
      snapshots: [published.body],
      storageBytes: 8,
      usedBytes: 11,
      limitBytes: GB,
    });
    expect(
      await usage.syncForAccount(account, billingPeriod(new Date())),
    ).toMatchObject({
      storageBytes: 11,
      gardenBytes: 3,
      cruxCount: 0,
      uploads: 3,
      uploadBytes: 11,
      downloads: 1,
      downloadBytes: 4,
    });
    await owner.put(other, chunk, Buffer.from('separate'));
    await web.delete('/home-backups').set('Authorization', auth).expect(204);
    await web.delete('/home-backups').set('Authorization', auth).expect(204);
    expect(await owner.list(account)).toMatchObject({
      snapshots: [],
      storageBytes: 0,
      usedBytes: 3,
    });
    expect(await sync.pullGarden(account)).toEqual(Buffer.from('zip'));
    expect(await owner.get(other, chunk)).toEqual(Buffer.from('separate'));
  });

  it('shows aggregate Home allowances across plan changes without disclosing private items', async () => {
    const web = await http();
    const route = '/home-backups/usage';
    await web.get(route).expect(401);
    await owner.put(account, chunk, bytes);
    await usage.recordSyncObject(account, 'garden', 'garden', 20);
    const read = async (id: typeof account) =>
      (
        await web
          .get(route)
          .set('Authorization', token(id))
          .expect('Cache-Control', 'private, no-store')
          .expect(200)
      ).body;
    expect(await read(account)).toEqual({
      planId: 'free',
      planName: 'Free',
      storageBytes: bytes.length,
      usedBytes: bytes.length + 20,
      limitBytes: GB,
      hardLimitBytes: 2 * GB,
      publishedBytes: 0,
      publishedTransferBytes: 0,
      transferBytes: bytes.length,
      transferLimitBytes: GB,
    });
    expect(await read(other)).toMatchObject({
      usedBytes: 0,
      storageBytes: 0,
      transferBytes: 0,
    });
    plan = 'gardener_plus';
    expect(await read(account)).toMatchObject({
      planName: 'Gardener Plus',
      hardLimitBytes: 20 * GB,
      limitBytes: 10 * GB,
      transferLimitBytes: 25 * GB,
    });
    await usage.recordSyncObject(other, 'garden', 'garden', 3 * GB);
    plan = 'free';
    expect(await read(other)).toMatchObject({
      usedBytes: 3 * GB,
      hardLimitBytes: 2 * GB,
    });
    await expect(owner.put(other, chunk, bytes)).rejects.toMatchObject({
      status: 402,
    });
  });

  it('bounds multipart and metadata and never accepts a caller-supplied account', async () => {
    const web = await http();
    const auth = token();
    const put = (key: string, data: Buffer) =>
      web
        .put('/home-backups/objects/' + key)
        .set('Authorization', auth)
        .attach('file', data, 'blob');
    for (const invalid of ['a', 'A'.repeat(64), 'a'.repeat(65)])
      await put(invalid, bytes).expect(400);
    await put(chunk, Buffer.alloc(0)).expect(400);
    await put(chunk, Buffer.alloc(MAX_HOME_OBJECT + 1)).expect(413);
    await put(chunk, Buffer.alloc(MAX_HOME_OBJECT)).expect(200);
    for (const invalid of [
      { ids: [chunk], accountId: other },
      { ids: [1] },
      { ids: Array(257).fill(rootId) },
    ])
      await web
        .post('/home-backups/missing')
        .set('Authorization', auth)
        .send(invalid)
        .expect(400);
    await web
      .post('/home-backups/snapshots')
      .set('Authorization', auth)
      .send({ id: chunk, title: 'no metadata' })
      .expect(400);
    await web
      .get('/home-backups/snapshots?cursor=invalid')
      .set('Authorization', auth)
      .expect(400);
    expect(await owner.list(account)).toMatchObject({
      storageBytes: MAX_HOME_OBJECT,
      snapshots: [],
    });
  });
  it('serializes concurrent ciphertext variants, confirms no early root and bills exactly one logical copy', async () => {
    const started = latch(),
      release = latch();
    const original = store.upload.bind(store);
    jest.spyOn(store, 'upload').mockImplementationOnce(async (options) => {
      await original(options);
      started.release();
      await release.promise;
    });
    const slow = owner.put(account, rootId, Buffer.from('loser'));
    const peer = service().backup;
    await started.promise;
    try {
      await expect(peer.publish(account, rootId)).rejects.toThrow(
        NotFoundException,
      );
      await expect(peer.clear(account)).rejects.toThrow('pending Home uploads');
      await peer.put(account, rootId, bytes);
      await peer.publish(account, rootId);
    } finally {
      release.release();
    }
    await expect(slow).resolves.toEqual({ id: rootId });
    expect(await owner.get(account, rootId)).toEqual(bytes);
    expect(await db()('sync_uploads')).toEqual([]);
    expect(await db()('home_backup_objects')).toHaveLength(1);
    expect(
      await usage.syncForAccount(account, billingPeriod(new Date())),
    ).toMatchObject({
      storageBytes: bytes.length,
      uploads: 1,
      uploadBytes: bytes.length,
    });
  });

  it('keeps uncertain writes fenced through restart and allows only audited cleanup before account closure', async () => {
    await owner.put(account, rootId, bytes);
    await owner.publish(account, rootId);
    const upload = store.upload.bind(store);
    jest.spyOn(store, 'upload').mockImplementationOnce(async (options) => {
      await upload(options);
      throw new Error('PUT response lost');
    });
    await expect(owner.put(account, chunk, bytes)).rejects.toThrow(
      'could not be confirmed',
    );
    const peer = service().backup;
    await expect(peer.clear(account)).rejects.toThrow('pending Home uploads');
    expect(await peer.missing(account, [rootId, chunk])).toEqual({
      missing: [chunk],
    });
    expect(await peer.list(account)).toMatchObject({
      storageBytes: bytes.length,
    });
    const intent = await db()('sync_uploads').first();
    const cleanup = new SyncAccountCleanup(repo, store);
    await db()('billing_account_state').insert({
      account_id: account,
      closing_at: new Date(),
    });
    await expect(cleanup.closeAccount(account)).rejects.toThrow(
      'pending sync uploads',
    );
    await expect(peer.put(account, id(3), bytes)).rejects.toThrow('closure');
    const recovery = new SyncUploadRecovery(repo, store);
    const options = {
      writerDrainConfirmed: true,
      reason: 'Isolated test writer stopped',
    };
    await expect(
      recovery.retire(other, intent.revision_id, options),
    ).rejects.toThrow(NotFoundException);
    await recovery.retire(account, intent.revision_id, options);
    expect(await db()('sync_recoveries')).toHaveLength(1);
    await cleanup.closeAccount(account);
    expect(await db()('home_backup_objects')).toEqual([]);
    expect(await db()('usage_sync_objects')).toEqual([]);
    expect(await db()('sync_uploads')).toEqual([]);
  });
  it('enforces shared limits before storage and at commit, including accounts that have no publishing author', async () => {
    await owner.put(account, rootId, bytes);
    await owner.publish(account, rootId);
    await usage.recordSyncObject(account, 'garden', 'garden', 2 * GB);
    expect(await owner.list(account)).toMatchObject({
      usedBytes: 2 * GB + 4,
      storageBytes: 4,
      limitBytes: GB,
    });
    const upload = jest.spyOn(store, 'upload');
    await expect(owner.put(account, chunk, bytes)).rejects.toMatchObject({
      status: 402,
    });
    expect(upload).not.toHaveBeenCalled();
    await usage.recordSyncObject(other, 'garden', 'garden', 2 * GB);
    await expect(owner.put(other, chunk, bytes)).rejects.toMatchObject({
      status: 402,
    });
    plan = 'gardener';
    expect(await owner.list(account)).toMatchObject({ limitBytes: 10 * GB });
    upload.mockRestore();
    const save = store.upload.bind(store);
    jest.spyOn(store, 'upload').mockImplementationOnce(async (options) => {
      await save(options);
      plan = 'free';
    });
    await expect(owner.put(account, chunk, bytes)).rejects.toMatchObject({
      status: 402,
    });
    expect(await owner.missing(account, [rootId, chunk])).toEqual({
      missing: [chunk],
    });
    expect(await db()('sync_uploads')).toEqual([]);
    suspended = true;
    await expect(owner.put(account, chunk, bytes)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(owner.publish(account, rootId)).rejects.toThrow(
      ForbiddenException,
    );
    expect(await owner.get(account, rootId)).toEqual(bytes);
    await owner.clear(account);
    expect(await owner.list(account)).toMatchObject({
      usedBytes: 2 * GB,
      storageBytes: 0,
    });
  });

  it('atomically rolls back metering failures and retains committed ciphertext after a lost SQL acknowledgment', async () => {
    jest
      .spyOn(usage, 'recordTransfer')
      .mockRejectedValueOnce(new Error('meter offline'));
    await expect(owner.put(account, chunk, bytes)).rejects.toThrow(
      'meter offline',
    );
    expect(await owner.missing(account, [chunk])).toEqual({ missing: [chunk] });
    expect(await db()('sync_uploads')).toEqual([]);
    expect(await db()('usage_sync_objects')).toEqual([]);
    expect(await db()('home_backup_objects')).toEqual([]);
    const locked = sync.locked.bind(sync);
    let calls = 0;
    jest.spyOn(sync, 'locked').mockImplementation(async (accountId, work) => {
      const result = await locked(accountId, work);
      if (++calls === 2) throw new Error('COMMIT response lost');
      return result;
    });
    await expect(owner.put(account, chunk, bytes)).resolves.toEqual({
      id: chunk,
    });
    expect(await service().backup.get(account, chunk)).toEqual(bytes);
    expect(
      await usage.syncForAccount(account, billingPeriod(new Date())),
    ).toMatchObject({
      storageBytes: bytes.length,
      uploads: 1,
      uploadBytes: bytes.length,
    });
  });

  it('keeps storage metered on failed deletion and isolates a delayed duplicate clear from a later generation', async () => {
    await owner.put(account, chunk, bytes);
    const original = store.deleteByPrefix.bind(store);
    const cleanup = jest
      .spyOn(store, 'deleteByPrefix')
      .mockRejectedValueOnce(new Error('provider busy'));
    await expect(owner.clear(account)).rejects.toThrow('Retry clearing');
    expect(Number((await db()('usage_sync_objects').first()).bytes)).toBe(
      bytes.length,
    );
    await expect(owner.put(account, rootId, bytes)).rejects.toThrow(
      'Finish clearing',
    );
    const entered = latch(),
      release = latch();
    cleanup.mockImplementationOnce(async (options) => {
      entered.release();
      await release.promise;
      return original(options);
    });
    const pending = owner.clear(account);
    await entered.promise;
    const peer = service().backup;
    try {
      await peer.clear(account);
      await peer.put(account, chunk, Buffer.from('new object'));
    } finally {
      release.release();
    }
    await pending;
    expect(await peer.get(account, chunk)).toEqual(Buffer.from('new object'));
    expect(await owner.list(account)).toMatchObject({
      storageBytes: 10,
      usedBytes: 10,
    });
  });
  it('pages through every retained encrypted root even with identical timestamps and a newer commit between pages', async () => {
    const web = await http();
    const auth = token();
    const path = '/home-backups/snapshots';
    for (let i = 1; i <= 102; ++i) {
      await owner.put(other, id(i), Buffer.from([i]));
      await owner.publish(other, id(i));
    }
    // No clock-based tie may strand an object behind the first 100.
    await db()('home_backup_objects').update({
      published_at: new Date('2025-01-01T00:00:00.000Z'),
    });
    const otherAuth = token(other);
    const first = (
      await web.get(path).set('Authorization', otherAuth).expect(200)
    ).body;
    expect(first.snapshots).toHaveLength(100);
    expect(first.nextCursor).toBe(id(3));
    const next = path + '?cursor=' + first.nextCursor;
    await web.get(next).set('Authorization', auth).expect(404);
    await owner.put(other, id(103), bytes);
    await owner.publish(other, id(103));
    const last = (
      await web.get(next).set('Authorization', otherAuth).expect(200)
    ).body;
    expect(last.nextCursor).toBeUndefined();
    expect(last.storageBytes).toBe(106);
    expect(
      [...first.snapshots, ...last.snapshots].map((row) => row.id),
    ).toEqual(Array.from({ length: 102 }, (_, i) => id(102 - i)));
    expect(await service().backup.get(other, last.snapshots[1].id)).toEqual(
      Buffer.from([1]),
    );
  }, 60_000);

  it('never serves truncated storage or removes a committed reference after a storage outage', async () => {
    await owner.put(account, chunk, bytes);
    const root = await owner.publish(account, chunk);
    jest
      .spyOn(store, 'download')
      .mockResolvedValueOnce({ data: Buffer.from('x'), metadata: {} })
      .mockRejectedValueOnce(new Error('unavailable'));
    for (let i = 0; i < 2; ++i)
      await expect(owner.get(account, chunk)).rejects.toMatchObject({
        status: 503,
      });
    expect(await service().backup.list(account)).toMatchObject({
      snapshots: [root],
      storageBytes: 4,
    });
    expect(
      await usage.syncForAccount(account, billingPeriod(new Date())),
    ).toMatchObject({ downloads: 0 });
    expect(await owner.get(account, chunk)).toEqual(bytes);
  });
  async function subscriptionFixture(hosted = false) {
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.BILLING_PROVIDER;
    process.env.STRIPE_TRIAL_DAYS = '0';
    const provider = new HostedCheckoutFixture();
    if (hosted) Object.defineProperty(provider, 'name', { value: 'stripe' });
    const payment = new BillingService(
      new BillingRepository(fixture.db, logger),
      logger,
      { send: jest.fn() } as never,
    );
    payment.useProvider(provider, {
      monthly: { planId: 'gardener', interval: 'month' },
    });
    const ai = new InferenceService(
      new InferenceRepository(fixture.db),
      payment,
      logger,
    );
    const generate = jest.fn().mockResolvedValue([
      {
        type: 'message_start',
        message: {
          role: 'assistant',
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Welcome home' },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 3 },
      },
      { type: 'message_stop' },
    ]);
    jest.spyOn(ai as any, 'provider').mockReturnValue({
      messages: {
        countTokens: jest.fn().mockResolvedValue({ input_tokens: 10 }),
        create: generate,
      },
    });
    jest.spyOn(ai, 'available').mockReturnValue(true);
    owner = service(payment).backup;
    const web = await http(payment, ai);
    return { web, provider, payment, generate };
  }

  it('uses the same subscription for Home storage and metered Gyro across activation and cancellation', async () => {
    const { web, provider, payment, generate } = await subscriptionFixture();
    const auth = token();
    const get = (path: string) =>
      web
        .get(path)
        .set('Authorization', auth)
        .expect(200)
        .then((r) => r.body);
    const post = (path: string) => web.post(path).set('Authorization', auth);
    const turn = (requestId = randomUUID()) =>
      post('/inference/v1/messages')
        .set('x-request-id', requestId)
        .send({
          model: 'garden-included',
          stream: true,
          max_tokens: 4096,
          system: 'Answer briefly.',
          messages: [{ role: 'user', content: 'Hello' }],
        });
    const upload = (key: string) =>
      web
        .put('/home-backups/objects/' + key)
        .set('Authorization', auth)
        .attach('file', bytes, 'object');
    await usage.recordSyncObject(account, 'garden', 'garden', 2 * GB);
    await upload(chunk).expect(402);
    await turn().expect(402);
    await post('/billing/checkout')
      .send({ planId: 'gardener', interval: 'month' })
      .expect(200);
    expect(await get('/billing/me')).toMatchObject({
      pendingCheckout: true,
      plan: { id: 'free' },
    });
    await turn().expect(402);
    expect(generate).not.toHaveBeenCalled();
    const [receipt] = provider.created.values();
    provider.complete(receipt.sessionId);
    await post('/billing/sync').send({}).expect(200);
    expect(await get('/home-backups/usage')).toMatchObject({
      planId: 'gardener',
      limitBytes: 10 * GB,
    });
    await upload(chunk).expect(200);
    await upload(chunk).expect(200);
    expect(await get('/home-backups/usage')).toMatchObject({
      storageBytes: bytes.length,
      transferBytes: bytes.length,
    });
    const requestId = randomUUID();
    const stream = await turn(requestId).expect(200);
    expect(stream.text).toContain('Welcome home');
    await turn(requestId).expect(409);
    expect(generate).toHaveBeenCalledTimes(1);
    const charge = cost(SONNET, {
      input: 10,
      output: 3,
      cacheRead: 0,
      cacheWrite: 0,
    });
    const aiUsage = await get('/inference/usage');
    expect(aiUsage).toMatchObject({
      planId: 'gardener',
      eligible: true,
      windows: [
        { durationHours: 5, usedMicrodollars: charge },
        { durationHours: 720, usedMicrodollars: charge },
      ],
    });
    expect(
      (
        await web
          .get('/inference/usage')
          .set('Authorization', token(other))
          .expect(200)
      ).body.eligible,
    ).toBe(false);
    const [active] = provider.subscriptions.values();
    provider.emit({
      id: 'evt_home_cancel',
      type: 'subscription.deleted',
      subscription: { ...active, status: 'canceled' },
    });
    await payment.handleWebhook(Buffer.from('{}'), 'fixture');
    expect(await get('/home-backups/usage')).toMatchObject({
      planId: 'free',
      storageBytes: bytes.length,
    });
    await turn().expect(402);
    await upload(rootId).expect(402);
    expect(generate).toHaveBeenCalledTimes(1);
    const restored = await web
      .get('/home-backups/objects/' + chunk)
      .set('Authorization', auth)
      .expect(200);
    expect(restored.body).toEqual(bytes);
  }, 60000);

  if (process.env.CRUX_HOME_CHECKOUT) {
    it('round trips a real Home through hosted checkout, cloud backups, Gyro and a downgrade', async () => {
      const { provider, payment, generate } = await subscriptionFixture(true);
      await app.listen(0, '127.0.0.1');
      const port = app.getHttpServer().address().port;
      const client = (stage: string) =>
        new Promise<void>((resolve, reject) => {
          const task = execFile(
            process.execPath,
            [join(__dirname, 'support/home-client.cjs')],
            {
              timeout: 60000,
              env: {
                HOME_RUNTIME: process.env.HOME_RUNTIME,
                CRUX_HOME_CHECKOUT: process.env.CRUX_HOME_CHECKOUT,
                PATH: process.env.PATH,
              },
            },
            (error) => (error ? reject(error) : resolve()),
          );
          task.stdin.end(
            JSON.stringify({ port, stage, accessToken: token().slice(7) }),
          );
        });
      await usage.recordSyncObject(account, 'garden', 'garden', 2 * GB);
      await client('free');
      const [receipt] = provider.created.values();
      provider.complete(receipt.sessionId);
      await client('paid');
      expect(generate).toHaveBeenCalledTimes(1);
      const [active] = provider.subscriptions.values();
      provider.emit({
        id: 'evt_home_downgrade',
        type: 'subscription.deleted',
        subscription: { ...active, status: 'canceled' },
      });
      await payment.handleWebhook(Buffer.from('{}'), 'fixture');
      await client('recover');
    }, 210000);
  }
});
