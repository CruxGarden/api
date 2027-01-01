import { atlasPath } from './atlas-address';
import { randomUUID } from 'node:crypto';
import { DESKTOP_SCHEMA_SQL } from './desktop-ddl';

// Shared by LocalGraphRuntime and the installation index. The caller holds
// the write transaction and supplies the scope after checking its session.
export interface GraphConnection {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: any[]): { changes: number | bigint };
    get(...params: any[]): any;
    all(...params: any[]): any[];
  };
}
type Scope = { homeId: string; authorId: string };
type Edge = 'gate' | 'graft' | 'growth';
type Entry = { id: string; value: unknown };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid private graph operation');
}
function validKind(kind: string) {
  check(
    typeof kind === 'string' &&
      /^[a-z][a-z0-9-]{0,63}$/.test(kind) &&
      !['page', 'garden', 'snapshot'].includes(kind),
  );
}
const timestamp = () => new Date().toISOString();

export function privateGraph(db: GraphConnection, { authorId, homeId }: Scope) {
  const scope = [authorId, homeId];
  check(scope.every((v) => typeof v === 'string' && v.length));
  function node(id: string, deleted = false) {
    check(typeof id === 'string' && uuid.test(id));
    const row = db
      .prepare(
        'SELECT kind,deleted,visibility,discoverable FROM cruxes WHERE id=? AND author_id=? AND home_id=?',
      )
      .get(id, ...scope);
    check(row && (deleted || row.deleted === null));
    return row;
  }
  function placed(parent: string, id: string, kind: string, deleted = false) {
    validKind(kind);
    node(parent);
    const row = node(id, deleted);
    check(
      row.kind === kind &&
        row.visibility === 'private' &&
        row.discoverable === 0,
    );
    const edges = db
      .prepare(
        `SELECT source_id,kind FROM dimensions WHERE target_id=? AND home_id=? AND type='garden' AND deleted IS NULL`,
      )
      .all(id, homeId);
    check(
      edges.length === 1 &&
        edges[0].source_id === parent &&
        edges[0].kind === 'private-content',
    );
    return row;
  }
  function put(id: string, key: string, data: unknown) {
    const value = JSON.stringify(data);
    check(typeof value === 'string');
    const now = timestamp();
    db.prepare(
      `INSERT INTO store(id,crux_id,visitor_id,key,value,mode,created,updated)
 VALUES(?,?,?,?,?,'protected',?,?) ON CONFLICT(crux_id,visitor_id,key) WHERE visitor_id IS NOT NULL
 DO UPDATE SET value=excluded.value,updated=excluded.updated WHERE store.value IS NOT excluded.value`,
    ).run(randomUUID(), id, authorId, key, value, now, now);
  }
  function get(id: string, key: string) {
    const row = db
      .prepare(
        "SELECT value FROM store WHERE crux_id=? AND visitor_id=? AND key=? AND mode='protected'",
      )
      .get(id, authorId, key);
    return row ? JSON.parse(row.value) : undefined;
  }
  function edge(
    source: string,
    target: string,
    type: Edge | 'garden',
    kind: string,
    rank: number | null = null,
  ) {
    const at = timestamp();
    db.prepare(
      `INSERT INTO dimensions(id,source_id,target_id,type,kind,weight,author_id,home_id,created,updated)
 VALUES(?,?,?,?,?,?,?,?,?,?)`,
    ).run(randomUUID(), source, target, type, kind, rank, ...scope, at, at);
  }
  function create(
    parent: string,
    kind: string,
    id: string,
    rank: number | null = null,
  ) {
    validKind(kind);
    node(parent);
    check(
      typeof id === 'string' &&
        uuid.test(id) &&
        !db
          .prepare(
            'SELECT 1 FROM dimensions WHERE source_id=? OR target_id=? LIMIT 1',
          )
          .get(id, id),
    );
    const at = timestamp();
    db.prepare(
      `INSERT INTO cruxes(id,kind,visibility,discoverable,author_id,home_id,created,updated)
 VALUES(?,?,'private',0,?,?,?,?)`,
    ).run(id, kind, ...scope, at, at);
    edge(parent, id, 'garden', 'private-content', rank);
  }
  // Adopt a private identity from an older API client without accepting
  // a foreign, public, already placed or unowned identity.
  function adopt(parent: string, kind: string, id: string) {
    validKind(kind);
    node(parent);
    const row = node(id, true);
    check(
      row.kind === kind &&
        row.visibility === 'private' &&
        row.discoverable === 0 &&
        id !== parent,
    );
    if (
      !db
        .prepare(
          "SELECT 1 FROM dimensions WHERE target_id=? AND type='garden' AND deleted IS NULL",
        )
        .get(id)
    )
      edge(parent, id, 'garden', 'private-content');
    placed(parent, id, kind, true);
  }
  function read(parent: string, kind: string, id: string) {
    if (
      !db.prepare('SELECT 1 FROM cruxes WHERE id=? AND deleted IS NULL').get(id)
    )
      return undefined;
    placed(parent, id, kind);
    return get(id, 'private:content');
  }
  function touch(parent: string, kind: string, id: string) {
    placed(parent, id, kind);
    db.prepare('UPDATE cruxes SET updated=? WHERE id=?').run(timestamp(), id);
  }
  function write(
    parent: string,
    kind: string,
    id: string,
    value: unknown,
    rank: number | null = null,
  ) {
    if (!db.prepare('SELECT 1 FROM cruxes WHERE id=?').get(id))
      create(parent, kind, id, rank);
    else {
      touch(parent, kind, id);
      if (rank !== null)
        db.prepare(
          "UPDATE dimensions SET weight=?,updated=? WHERE target_id=? AND source_id=? AND type='garden' AND kind='private-content' AND deleted IS NULL AND weight IS NOT ?",
        ).run(rank, timestamp(), id, parent, rank);
    }
    put(id, 'private:content', value);
  }
  function remove(parent: string, kind: string, id: string, restore = false) {
    const row = placed(parent, id, kind, true);
    check((row.deleted !== null) === restore);
    const now = timestamp();
    db.prepare('UPDATE cruxes SET deleted=?,updated=? WHERE id=?').run(
      restore ? null : now,
      now,
      id,
    );
  }
  function link(
    source: string,
    target: string,
    type: Edge,
    kind = 'private-link',
  ) {
    check(source !== target && ['gate', 'growth', 'graft'].includes(type));
    validKind(kind);
    node(source);
    node(target);
    if (
      !db
        .prepare(
          'SELECT 1 FROM dimensions WHERE source_id=? AND target_id=? AND type=? AND kind=? AND home_id=? AND deleted IS NULL',
        )
        .get(source, target, type, kind, homeId)
    )
      edge(source, target, type, kind);
  }
  // Reconnect an existing private collection to a soft-deleted target during
  // an upgrade. Visibility is still checked by the requesting projection.
  function importReference(source: string, target: string, kind: string) {
    validKind(kind);
    node(source);
    const existing = db
      .prepare('SELECT 1 FROM cruxes WHERE id=? AND author_id=? AND home_id=?')
      .get(target, ...scope);
    if (!existing) return;
    if (
      !db
        .prepare(
          "SELECT 1 FROM dimensions WHERE source_id=? AND target_id=? AND type='graft' AND kind=? AND home_id=? AND deleted IS NULL",
        )
        .get(source, target, kind, homeId)
    )
      edge(source, target, 'graft', kind);
  }
  function unlink(
    source: string,
    target: string,
    type: Edge,
    kind = 'private-link',
  ) {
    check(['gate', 'growth', 'graft'].includes(type));
    validKind(kind);
    node(source);
    node(target, true);
    const now = timestamp();
    db.prepare(
      'UPDATE dimensions SET deleted=?,updated=? WHERE source_id=? AND target_id=? AND type=? AND kind=? AND home_id=? AND deleted IS NULL',
    ).run(now, now, source, target, type, kind, homeId);
  }
  function children(parent: string, kind: string) {
    validKind(kind);
    node(parent);
    return db
      .prepare(
        `SELECT c.id,s.value,d.weight FROM dimensions d
 JOIN cruxes c ON c.id=d.target_id LEFT JOIN store s ON s.crux_id=c.id AND s.visitor_id=c.author_id AND s.key='private:content' AND s.mode='protected'
 WHERE d.source_id=? AND d.home_id=? AND d.type='garden' AND d.kind='private-content' AND d.deleted IS NULL
 AND c.author_id=? AND c.home_id=? AND c.kind=? AND c.visibility='private' AND c.discoverable=0 AND c.deleted IS NULL
 ORDER BY d.weight,d.rowid`,
      )
      .all(parent, homeId, ...scope, kind);
  }
  function list(parent: string, kind: string) {
    return children(parent, kind).map(({ id, value }) => {
      check(typeof value === 'string');
      return { id, value: JSON.parse(value) };
    });
  }
  function state(parent: string, kind: string) {
    validKind(kind);
    node(parent);
    return get(parent, 'private:set:' + kind);
  }
  function replace(
    parent: string,
    kind: string,
    items: Entry[],
    data: unknown,
  ) {
    const prior = new Map(children(parent, kind).map((row) => [row.id, row]));
    const ids = new Set(items.map((i) => i.id));
    check(ids.size === items.length);
    for (const [id] of prior) if (!ids.has(id)) remove(parent, kind, id);
    items.forEach(({ id, value }, i) => {
      const row = prior.get(id);
      if (!row || row.value !== JSON.stringify(value) || row.weight !== i)
        write(parent, kind, id, value, i);
    });
    put(parent, 'private:set:' + kind, { data });
  }
  return {
    create,
    adopt,
    touch,
    read,
    write,
    remove,
    link,
    unlink,
    importReference,
    list,
    state,
    replace,
  };
}

// A separate graph for an installation's shared data. Never attach
// a private profile database in order to resolve cross-profile references.
export function installationGraph(db: GraphConnection) {
  db.exec(DESKTOP_SCHEMA_SQL);
  const key = 'cruxgarden:private:root';
  let root = db
    .prepare('SELECT value FROM settings WHERE key=?')
    .get(key)?.value;
  if (!root) {
    check(!db.prepare('SELECT 1 FROM cruxes LIMIT 1').get());
    root = randomUUID();
    const at = timestamp();
    db.prepare(
      `INSERT INTO cruxes(id,kind,visibility,discoverable,author_id,home_id,created,updated)
 VALUES(?,'garden','private',0,?,?,?,?)`,
    ).run(root, root, root, at, at);
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(key, root);
  }
  check(
    uuid.test(root) &&
      db
        .prepare(
          "SELECT 1 FROM cruxes WHERE id=? AND author_id=? AND home_id=? AND kind='garden' AND deleted IS NULL",
        )
        .get(root, root, root),
  );
  return {
    root: root as string,
    ...privateGraph(db, { authorId: root, homeId: root }),
  };
}

interface Owner {
  installation<T>(
    operation: (
      db: GraphConnection & { transaction<R>(fn: () => R): () => R },
    ) => T,
  ): Promise<T>;
}
export function contentGraph(db: Owner, access: Scope) {
  const scope = { ...access };
  const run = <T>(
    fn: (graph: ReturnType<typeof privateGraph>, c: GraphConnection) => T,
  ) =>
    db.installation((c) =>
      c.transaction(() => fn(privateGraph(c, scope), c))(),
    );
  return {
    read: (parent: string, kind: string) =>
      run((g) => {
        const saved = g.state(parent, kind);
        if (!saved) return undefined;
        return { items: g.list(parent, kind), state: saved.data };
      }),
    replace: (
      parent: string,
      kind: string,
      items: Entry[],
      data?: unknown,
      retireSetting?: string,
    ) => {
      const captured = structuredClone({ items, data });
      return run((g, c) => {
        g.replace(parent, kind, captured.items, captured.data);
        if (retireSetting)
          c.prepare('DELETE FROM settings WHERE key=?').run(retireSetting);
      });
    },
    unlink: (source: string, target: string, type: Edge, kind: string) =>
      run((g) => g.unlink(source, target, type, kind)),
  };
}

// Offline adapters can keep one record per file. The trusted local pairing
// supplies the expected garden. Never derive access from a pasted address.
export function readPortableContent(
  garden: unknown,
  record: unknown,
  expectedKind: string,
) {
  validKind(expectedKind);
  const object = (v: unknown): Record<string, unknown> => {
    check(v && typeof v === 'object' && !Array.isArray(v));
    return v as Record<string, unknown>;
  };
  const identity = (obj: unknown, kind: string) => {
    const c = object(obj);
    check(
      typeof c.id === 'string' &&
        uuid.test(c.id) &&
        c.kind === kind &&
        c.visibility === 'private' &&
        c.discoverable === false,
    );
    return c.id;
  };
  const parent = identity(garden, 'garden');
  const data = object(record);
  const id = identity(data.crux, expectedKind);
  const edge = object(data.dimension);
  check(
    parent !== id &&
      typeof edge.id === 'string' &&
      uuid.test(edge.id) &&
      edge.sourceId === parent &&
      edge.targetId === id &&
      edge.type === 'garden' &&
      edge.kind === 'private-content' &&
      data.address === atlasPath({ gardenId: parent, cruxId: id }) &&
      data.value !== undefined,
  );
  return { id, parent, value: data.value };
}
