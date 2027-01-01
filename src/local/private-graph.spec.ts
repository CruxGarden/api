import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  readPortableContent,
  installationGraph,
  privateGraph,
} from './private-graph';

describe('local private content', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec('BEGIN IMMEDIATE');
  });
  afterEach(() => {
    db.close();
  });
  it('reads private payloads through their placement and refuses foreign identities', () => {
    const g = installationGraph(db);
    const room = randomUUID(),
      id = randomUUID(),
      person = randomUUID();
    g.write(g.root, 'profile', person, { name: 'Person' });
    g.write(g.root, 'room', room, {});
    g.write(room, 'message', id, { text: 'Secret' });
    g.link(id, person, 'gate');
    g.link(id, person, 'gate');
    expect(g.read(room, 'message', id)).toEqual({ text: 'Secret' });
    expect(() => g.read(person, 'message', id)).toThrow();
    expect(() => g.write(g.root, 'profile', id, {})).toThrow();
    expect(() => g.write(g.root, 'page', randomUUID(), {})).toThrow();
    expect(() => g.link(room, randomUUID(), 'graft')).toThrow();
    expect(() =>
      privateGraph(db, { authorId: randomUUID(), homeId: g.root }).read(
        room,
        'message',
        id,
      ),
    ).toThrow();
    expect(
      JSON.stringify(db.prepare('SELECT * FROM cruxes').all()),
    ).not.toContain('Secret');
    expect(
      db
        .prepare("SELECT count(*) AS n FROM dimensions WHERE type='gate'")
        .get(),
    ).toEqual({ n: 1 });
    db.exec('COMMIT; BEGIN');
    expect(installationGraph(db).root).toBe(g.root);
    g.remove(room, 'message', id);
    expect(g.read(room, 'message', id)).toBeUndefined();
    g.remove(room, 'message', id, true);
    expect(g.read(room, 'message', id)).toEqual({ text: 'Secret' });
  });
  it('preserves ordering and rejects partial replacement in an owner transaction', () => {
    const g = installationGraph(db);
    const a = { id: randomUUID(), value: 'A' },
      b = { id: randomUUID(), value: 'B' };
    g.replace(g.root, 'entry', [a, b], { page: 1 });
    g.replace(g.root, 'entry', [b, a], { page: 2 });
    expect(g.list(g.root, 'entry')).toEqual([b, a]);
    expect(g.state(g.root, 'entry')).toEqual({ data: { page: 2 } });
    db.exec('SAVEPOINT before_invalid');
    expect(() =>
      g.replace(g.root, 'entry', [{ id: g.root, value: 1 }], {}),
    ).toThrow();
    db.exec('ROLLBACK TO before_invalid');
    expect(g.list(g.root, 'entry')).toEqual([b, a]);
    g.replace(g.root, 'entry', [], { page: 0 });
    expect(g.list(g.root, 'entry')).toEqual([]);
    expect(g.state(g.root, 'entry')).toEqual({ data: { page: 0 } });
  });
});

it('rejects a portable record moved between local pairings or mapped to a second URL', () => {
  const garden = {
    id: randomUUID(),
    kind: 'garden',
    visibility: 'private',
    discoverable: false,
  };
  const crux = { ...garden, id: randomUUID(), kind: 'saved-visit' };
  const dimension = {
    id: randomUUID(),
    sourceId: garden.id,
    targetId: crux.id,
    type: 'garden',
    kind: 'private-content',
  };
  const record = {
    crux,
    dimension,
    address: '/garden/' + garden.id + '/crux/' + crux.id,
    value: { text: 'Local only' },
  };
  expect(readPortableContent(garden, record, 'saved-visit').id).toBe(crux.id);
  expect(() =>
    readPortableContent({ ...garden, id: randomUUID() }, record, 'saved-visit'),
  ).toThrow();
  expect(() =>
    readPortableContent(
      garden,
      { ...record, address: record.address + '?other' },
      'saved-visit',
    ),
  ).toThrow();
  expect(() =>
    readPortableContent(
      garden,
      { ...record, crux: { ...crux, discoverable: true } },
      'saved-visit',
    ),
  ).toThrow();
});
