import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DimensionType } from '../common/types/enums';
import { LocalGraphRuntime } from './graph-runtime';

describe('Garden destinations', () => {
  let db: LocalGraphRuntime, dir: string, root: string;
  const scope = { authorId: randomUUID(), homeId: randomUUID() };
  const create = (
    gardenId?: string,
    title = 'Films',
    kind: 'page' | 'garden' = 'garden',
  ) =>
    db.createCrux({
      ...scope,
      gardenId,
      title,
      kind,
      slug: randomUUID(),
      meta: { home: { version: 1, view: 'film' } },
    });
  const edge = (sourceId: string, targetId: string, kind = 'membership') =>
    db.execute(({ dimension }) =>
      dimension.create({
        ...scope,
        sourceId,
        targetId,
        kind,
        type: DimensionType.GARDEN,
      }),
    );
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nav-'));
    db = await LocalGraphRuntime.create(join(dir, 'garden.db'));
    root = (await db.enterLocalGarden()).id;
  });
  afterEach(async () => {
    await db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it('keeps feature-only content outside general navigation, even by ID', async () => {
    const calendar = await create(root, 'Calendar', 'page');
    const id = randomUUID();
    const content = db.privateContent(scope);
    await content.replace(calendar, 'agenda', [
      { id, value: { title: 'Private' } },
    ]);
    expect(await content.read(calendar, 'agenda')).toMatchObject({
      items: [{ id, value: { title: 'Private' } }],
    });
    expect(await db.navigateGarden({ cruxId: id })).toEqual({
      status: 'unavailable',
    });
    const invalid = db.privateContent({ ...scope, authorId: randomUUID() });
    await expect(invalid.read(calendar, 'agenda')).rejects.toThrow();
  });
  it('corrects a stale film link after a move and restart without planting a second copy', async () => {
    const library = await create(root, 'Library'),
      films = await create(library),
      cruxId = await create(films, 'Across the Stillwater', 'page');
    expect(await db.navigateGarden({})).toMatchObject({
      garden: { id: root },
      items: [{ id: library }],
    });
    expect(await db.navigateGarden({ cruxId: films })).toMatchObject({
      garden: { id: films },
      cruxId: null,
    });
    const family = await create(films, 'Family films');
    const move = {
      ...scope,
      gardenId: family,
      memberId: cruxId,
      expectedParents: [films],
    };
    await db.moveGardenMember(move);
    await expect(db.moveGardenMember(move)).rejects.toThrow('changed');
    await db.updateCrux(library, { title: 'Our library' });
    await db.close();
    db = await LocalGraphRuntime.open(join(dir, 'garden.db'));
    expect(await db.navigateGarden({ cruxId, gardenId: films })).toMatchObject({
      status: 'ready',
      garden: { id: family },
      view: 'film',
      chain: [
        { id: root },
        { title: 'Our library' },
        { id: films },
        { id: family },
      ],
      cruxId,
    });
    expect(await db.gardenParents(cruxId)).toHaveLength(1);
  });
  it('handles choice, missing, unplaced, cyclic and snapshot links without inventing parents', async () => {
    const a = await create(),
      b = await create(),
      cruxId = await create(undefined, 'Film', 'page');
    await edge(a, cruxId, 'derivation');
    expect(await db.navigateGarden({ cruxId })).toMatchObject({
      status: 'unplaced',
    });
    await edge(a, cruxId);
    await edge(b, cruxId);
    expect(await db.navigateGarden({ cruxId })).toMatchObject({
      status: 'choose',
    });
    expect(await db.navigateGarden({ cruxId, gardenId: b })).toMatchObject({
      garden: { id: b },
    });
    await edge(a, b);
    await edge(b, a);
    expect(await db.navigateGarden({ gardenId: a })).toEqual({
      status: 'unavailable',
      reason: 'cycle',
    });
    await db.run("UPDATE cruxes SET kind='snapshot' WHERE id=?", [cruxId]);
    expect(await db.navigateGarden({ cruxId })).toMatchObject({
      reason: 'snapshot',
    });
    await db.run("UPDATE cruxes SET deleted='yes' WHERE id=?", [a]);
    expect(await db.navigateGarden({ gardenId: b })).toEqual({
      status: 'unavailable',
    });
  });
  it('bounds pages and hides other profiles including their paths', async () => {
    const a = await create(root),
      b = await create(a),
      c = await create(a);
    const ids = [b, c].sort();
    expect(await db.navigateGarden({ gardenId: a, limit: 1 })).toMatchObject({
      items: [{ id: ids[0] }],
      next: ids[0],
    });
    expect(
      await db.navigateGarden({ gardenId: a, after: ids[0] }),
    ).toMatchObject({ items: [{ id: ids[1] }], next: null });
    expect(await db.navigateGarden({ gardenId: a }, scope)).toEqual({
      status: 'unavailable',
    });
    expect(await db.navigateGarden({ gardenId: root }, scope)).toEqual({
      status: 'unavailable',
    });
    await expect(db.navigateGarden({ gardenId: 'Films' })).rejects.toThrow(
      'Invalid',
    );
    await expect(db.navigateGarden({ limit: 101 })).rejects.toThrow('Invalid');
  });
});
