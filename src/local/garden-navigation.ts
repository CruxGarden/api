import { isUUID } from 'class-validator';
import { DbService } from '../common/services/db.service';
import { LOCAL_GARDEN_ID } from './garden-entry.repository';

export interface NavigationInput {
  gardenId?: string;
  cruxId?: string | null;
  after?: string;
  limit?: number;
}
export interface NavigationIdentity {
  id: string;
  slug: string;
  title: string;
  kind: string | null;
}
export type NavigationResult =
  | { status: 'unavailable'; reason?: 'snapshot' | 'cycle' | 'depth' }
  | { status: 'unplaced'; crux: NavigationIdentity }
  | { status: 'choose'; choices: NavigationIdentity[] }
  | {
      status: 'ready';
      garden: NavigationIdentity;
      cruxId: string | null;
      item: NavigationIdentity;
      chain: NavigationIdentity[];
      containers: NavigationIdentity[];
      items: NavigationIdentity[];
      next: string | null;
      view: 'film' | null;
    };

export function captureNavigation(input: NavigationInput) {
  const { gardenId, cruxId, after, limit = 24 } = input;
  if (
    (gardenId !== undefined && !isUUID(gardenId)) ||
    (cruxId !== undefined && cruxId !== null && !isUUID(cruxId)) ||
    (after !== undefined && !isUUID(after)) ||
    !Number.isInteger(limit) ||
    limit < 0 ||
    limit > 100
  )
    throw new Error('Invalid Garden destination');
  return { gardenId, cruxId, after, limit };
}

// The local desktop owner has the whole selected database. An isolated Home
// host additionally scopes reads to its own installation and author. This
// scope is supplied by the owner, never by the navigation request.
export type NavigationScope = { authorId: string; homeId: string };

export class GardenNavigation {
  constructor(
    private readonly db: DbService,
    private readonly scope?: NavigationScope,
  ) {}

  private identities() {
    const rows = this.db
      .query()('cruxes as c')
      .whereNull('c.deleted')
      // A private placement can only be opened through the owning feature,
      // even if another caller already knows its UUID.
      .whereNotExists(function () {
        this.select('id')
          .from('dimensions as placement')
          .whereRaw('placement.target_id = c.id')
          .where({
            'placement.type': 'garden',
            'placement.kind': 'private-content',
          })
          .whereNull('placement.deleted');
      })
      .select('c.id', 'c.slug', 'c.title', 'c.kind');
    if (this.scope)
      rows.where({
        'c.author_id': this.scope.authorId,
        'c.home_id': this.scope.homeId,
      });
    return rows;
  }

  private edges() {
    return this.db
      .query()('dimensions')
      .where({ type: 'garden', kind: 'membership' })
      .whereNull('deleted');
  }

  private async parents(id: string): Promise<NavigationIdentity[] | null> {
    const ids = await this.edges()
      .where({ target_id: id })
      .distinct('source_id')
      .limit(101);
    if (ids.length > 100) return null;
    if (!ids.length) return [];
    const rows = await this.identities()
      .where('c.kind', 'garden')
      .whereIn(
        'c.id',
        ids.map((row) => row.source_id),
      )
      .orderBy('c.id');
    // Never present a partial, apparently unique path through a broken edge.
    return rows.length === ids.length ? rows : null;
  }

  async resolve(
    input: ReturnType<typeof captureNavigation>,
  ): Promise<NavigationResult> {
    const unavailable = { status: 'unavailable' } as const;
    const { gardenId, cruxId, after, limit } = input;
    const target =
      cruxId ??
      gardenId ??
      (
        await this.db
          .query()('settings')
          .where({ key: LOCAL_GARDEN_ID })
          .first('value')
      )?.value;
    if (!target) return unavailable;
    const item: NavigationIdentity = await this.identities()
      .where('c.id', target)
      .first();
    if (!item) return unavailable;
    if (item.kind === 'snapshot')
      return { status: 'unavailable', reason: 'snapshot' };
    let garden = item;
    let view: 'film' | null = null;
    if (item.kind !== 'garden') {
      if (!cruxId) return unavailable;
      const choices = await this.parents(item.id);
      if (!choices) return unavailable;
      if (!choices.length) return { status: 'unplaced', crux: item };
      const parent =
        choices.length === 1
          ? choices[0]
          : choices.find((p) => p.id === gardenId);
      if (!parent) return { status: 'choose', choices };
      garden = parent;
      const hint = await this.identities()
        .where('c.id', item.id)
        .whereRaw(
          "CASE WHEN json_valid(c.meta) THEN json_extract(c.meta,'$.home.version') = 1 AND json_extract(c.meta,'$.home.view') = 'film' END",
        )
        .first();
      if (hint && item.kind === 'page') view = 'film';
    }

    const chain: NavigationIdentity[] = [];
    const seen = new Set<string>();
    let current = garden;
    let containers: NavigationIdentity[];
    for (;;) {
      if (seen.has(current.id))
        return { status: 'unavailable', reason: 'cycle' };
      if (seen.size >= 256) return { status: 'unavailable', reason: 'depth' };
      seen.add(current.id);
      chain.push(current);
      const parents = await this.parents(current.id);
      if (!parents) return unavailable;
      if (parents.length !== 1) {
        if (parents.some((p) => seen.has(p.id)))
          return { status: 'unavailable', reason: 'cycle' };
        containers = parents;
        break;
      }
      current = parents[0];
    }
    // Stable global ID order, including across page boundaries.
    const rows: NavigationIdentity[] =
      item === garden && limit
        ? await this.identities()
            .whereIn(
              'c.id',
              this.edges().where({ source_id: garden.id }).select('target_id'),
            )
            .where((q) =>
              q.whereNull('c.kind').orWhereNot('c.kind', 'snapshot'),
            )
            .where('c.id', '>', after ?? '')
            .orderBy('c.id')
            .limit(limit + 1)
        : [];
    const items = rows.slice(0, limit);
    return {
      status: 'ready',
      garden,
      cruxId: item === garden ? null : item.id,
      item,
      chain: chain.reverse(),
      containers,
      items,
      next: rows.length > limit ? items[items.length - 1].id : null,
      view,
    };
  }
}
