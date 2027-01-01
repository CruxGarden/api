// A local address describes intent. Only the owner's current, authorized
// projection can validate the placement, relationships and snapshot.
const uuid = '[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}';
const identity = new RegExp('^' + uuid + '$');
const dimensions = ['gate', 'graft', 'growth'];
const fields = new Set([
  'gardenId',
  'cruxId',
  ...dimensions.map((key) => key + 'Id'),
]);
const option = '(?:' + dimensions.join('|') + ')=' + uuid;
const path = new RegExp(
  '^/garden/(' +
    uuid +
    ')(?:/crux/(' +
    uuid +
    ')(?:\\?(' +
    option +
    '(?:&' +
    option +
    '){0,2}))?)?$',
);

// The native map also accepts internal discovery requests with a single ID
// or no fields. Those can never be parsed or copied as a public address.
export function atlasFields(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result: Record<string, string> = {};
  for (const [key, id] of Object.entries(value)) {
    if (!fields.has(key) || typeof id !== 'string' || !identity.test(id))
      return null;
    result[key] = id.toLowerCase();
  }
  if (
    (!result.gardenId || !result.cruxId) &&
    (result.gateId || result.graftId || result.growthId)
  )
    return null;
  return result;
}

// Note rendering distinguishes an unavailable local token from prose.
// Even a token with a repeated key must pass the full parser to be opened.
export function isAtlasToken(text: unknown) {
  return typeof text === 'string' && text.length <= 256 && path.test(text);
}

export function parseAtlasAddress(text: unknown, homeId: string) {
  if (typeof text !== 'string' || text.length > 256) return null;
  const match = path.exec(text);
  if (!match) return null;
  const [, garden, item, query] = match;
  const gardenId = garden.toLowerCase();
  if (!item) return gardenId === homeId ? { gardenId } : null;
  const cruxId = item.toLowerCase();
  if (cruxId === homeId) return null;
  const address: Record<string, string> = { gardenId, cruxId };
  for (const pair of query?.split('&') ?? []) {
    const [key, id] = pair.split('=');
    if (Object.prototype.hasOwnProperty.call(address, key + 'Id')) return null;
    address[key + 'Id'] = id.toLowerCase();
  }
  return address;
}

export function atlasPath(value: unknown) {
  const address = atlasFields(value);
  if (!address?.gardenId) return null;
  const root = '/garden/' + address.gardenId;
  if (!address.cruxId) return root;
  const query = [];
  for (const key of dimensions) {
    const id = address[key + 'Id'];
    if (id) query.push(key + '=' + id);
  }
  return (
    root +
    '/crux/' +
    address.cruxId +
    (query.length ? '?' + query.join('&') : '')
  );
}
