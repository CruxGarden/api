import { randomUUID } from 'node:crypto';
import { atlasPath, parseAtlasAddress } from './atlas-address';
it('round trips one address with all four Dimensions in canonical order', () => {
  const home = randomUUID(),
    item = randomUUID(),
    gate = randomUUID(),
    graft = randomUUID(),
    growth = randomUUID();
  const url = '/garden/' + home + '/crux/' + item;
  const input =
    '/garden/' +
    home.toUpperCase() +
    '/crux/' +
    item +
    '?growth=' +
    growth +
    '&graft=' +
    graft +
    '&gate=' +
    gate;
  expect(atlasPath(parseAtlasAddress(input, home))).toBe(
    url + '?gate=' + gate + '&graft=' + graft + '&growth=' + growth,
  );
  expect(
    parseAtlasAddress(url + '?gate=' + gate + '&gate=' + gate, home),
  ).toBeNull();
  expect(parseAtlasAddress(url + '?grant=' + gate, home)).toBeNull();
  expect(atlasPath({ gardenId: home, growthId: growth })).toBeNull();
});
