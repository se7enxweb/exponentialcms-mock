/**
 * The same requests against a real Exponential (EXPONENTIAL_CONTRACT_URL: a demo or test site, anonymous reads only)
 * and against the mock: the answers must have the same shape (keys and types, error codes, paths, headers). Skipped
 * without the variable.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockServer, mockSite } from '../src/index.js';
import { comparable, shapeDiff, type Shape } from './shape.js';

const url = process.env['EXPONENTIAL_CONTRACT_URL']?.replace(/\/+$/, '');
const skip = url ? false : 'EXPONENTIAL_CONTRACT_URL is not set';

function mock(): ReturnType<typeof createMockServer> {
  const site = mockSite({ languages: ['eng-US', 'ger-DE'] }).folder({ name: 'Fitness' }, (f) => f.article({ title: 'Morning habits', intro: 'Habits for the morning.', body: 'Text.' }).article({ title: 'Evening' }));
  for (let i = 0; i < 4; i++) site.folder({ name: `Section ${i}` });
  return createMockServer({ site });
}

interface Answer {
  status: number;
  headers: Headers;
  body: unknown;
}

async function send(base: string, fetchImpl: (input: string, init: RequestInit) => Promise<Response>, body: unknown, init: { method?: string; headers?: Record<string, string>; query?: string } = {}): Promise<Answer> {
  const target = `${base}/api/graphql${init.query ?? ''}`;
  const response = await fetchImpl(target, init.method === 'GET'
    ? { method: 'GET', headers: init.headers ?? {} }
    : { method: 'POST', headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, headers: response.headers, body: parsed };
}

const DOCUMENTS: [string, unknown][] = [
  ['the root node with its children and cursors', { query: '{ node(urlAlias: "/") { id name classIdentifier className url urlAlias language languages mainLanguage published modified sectionId remoteId location { id parentId depth pathString hidden invisible priority urlAlias url } children(limit: 2) { totalCount nodes { id name urlAlias url } edges { cursor node { id } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor } } } }' }],
  ['a node by id with its parent, and a node that is not there', { query: '{ a: node(id: 2) { id parent { id } } b: node(id: 999999) { id } }' }],
  ['node without a way to find it', { query: '{ node { id } }' }],
  ['node with two ways to find it', { query: '{ node(id: 2, urlAlias: "x") { id } }' }],
  ['children by cursor', { query: '{ children(parentId: 2, first: 1, depth: 2) { totalCount pageInfo { hasNextPage hasPreviousPage startCursor endCursor } edges { cursor } } }' }],
  ['a cursor the API did not give', { query: '{ children(parentId: 2, first: 1, after: "bogus") { totalCount } }' }],
  ['children of a node that is not there', { query: '{ children(parentId: 999999) { totalCount nodes { id } } }' }],
  ['search by text', { query: '{ search(text: "habits", limit: 2, facets: ["class"]) { totalCount engine facets { field } nodes { id name } pageInfo { hasNextPage } } }' }],
  ['search by a filter alone (the kernel engine finds nothing)', { query: '{ search(classes: ["folder"], limit: 2) { totalCount engine nodes { id } } }' }],
  ['search without text or filter', { query: '{ search(limit: 2) { totalCount } }' }],
  ['who is asking, where', { query: '{ siteaccess { name languages rootNodeId schemaHash } currentUser { id login name anonymous signedInBy } translations { code name } }' }],
  ['contentClasses for an anonymous request', { query: '{ contentClasses { identifier } }' }],
  ['introspection for an anonymous request', { query: '{ __schema { queryType { name } } }' }],
  ['__typename', { query: '{ node(urlAlias: "") { __typename } }' }],
  ['a preview token that is not valid', { query: '{ preview(token: "exp1.bogus") { id } }' }],
  ['a field that does not exist', { query: '{ node(id: 2) { nme } }' }],
  ['a syntax error', { query: '{ node(id: 2 { id } }' }],
  ['a wrong variable', { query: 'query ($id: Int) { node(id: $id) { id } }', variables: { id: 'x' } }],
  ['too deep', { query: `{ node(id: 2) {${' parent {'.repeat(13)} id${' }'.repeat(13)} } }` }],
  ['too complex', { query: '{ children(parentId: 2, first: 100) { nodes { children(first: 100) { nodes { id name } } } } }' }],
  ['a persisted query that is not there', { id: 'no-such-persisted-query' }],
  ['a body that is not JSON', 'not json'],
];

test('the answers of the real site and of the mock have the same shape', { skip }, async () => {
  const site = url ?? '';
  const fake = mock();
  const differences: string[] = [];
  for (const [name, body] of DOCUMENTS) {
    const real = await send(site, (i, init) => fetch(i, init), body);
    const ours = await send('https://www.example.com', fake.fetch, body);
    const a = comparable(real.status, real.body);
    const b = comparable(ours.status, ours.body);
    const diff = shapeDiff(a as unknown as Shape, b as unknown as Shape);
    if (diff.length > 0) differences.push(`${name}:\n  ${diff.join('\n  ')}\n  real: ${JSON.stringify(real.body).slice(0, 400)}\n  mock: ${JSON.stringify(ours.body).slice(0, 400)}`);
    for (const header of ['x-graphql-schema', 'x-request-id', 'content-type']) {
      if (real.headers.has(header) !== ours.headers.has(header)) differences.push(`${name}: header ${header} ${real.headers.has(header) ? 'only on the real site' : 'only in the mock'}`);
    }
    // cache tags: both or neither, and the same kinds of tags
    const tagKinds = (h: Headers): string[] => [...new Set((h.get('x-exponential-cache-tags') ?? '').split(' ').filter((t) => t !== '').map((t) => t.replace(/\d+$/, '')))].sort();
    if (real.status === 200 && JSON.stringify(tagKinds(real.headers)) !== JSON.stringify(tagKinds(ours.headers))) {
      differences.push(`${name}: cache tag kinds ${JSON.stringify(tagKinds(real.headers))} != ${JSON.stringify(tagKinds(ours.headers))}`);
    }
  }
  assert.deepEqual(differences, []);
});

test('the persisted query by GET, an unknown key and the rate limit headers have the same shape', { skip }, async () => {
  const site = url ?? '';
  const fake = mock();
  const real = await send(site, (i, init) => fetch(i, init), undefined, { method: 'GET', query: '?id=no-such-persisted-query' });
  const ours = await send('https://www.example.com', fake.fetch, undefined, { method: 'GET', query: '?id=no-such-persisted-query' });
  assert.deepEqual(shapeDiff(comparable(real.status, real.body) as unknown as Shape, comparable(ours.status, ours.body) as unknown as Shape), []);
  const realKey = await send(site, (i, init) => fetch(i, init), { query: '{ siteaccess { name } }' }, { headers: { Authorization: 'Bearer expk_contract_test_unknown_key' } });
  const ourKey = await send('https://www.example.com', fake.fetch, { query: '{ siteaccess { name } }' }, { headers: { Authorization: 'Bearer expk_contract_test_unknown_key' } });
  assert.equal(ourKey.status, realKey.status);
  assert.deepEqual(ourKey.body, realKey.body);
  const plain = await send(site, (i, init) => fetch(i, init), { query: '{ siteaccess { name } }' });
  const ourPlain = await send('https://www.example.com', fake.fetch, { query: '{ siteaccess { name } }' });
  for (const header of ['x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'cache-control']) {
    assert.equal(ourPlain.headers.has(header), plain.headers.has(header), header);
  }
  assert.equal(ourPlain.headers.get('cache-control'), plain.headers.get('cache-control'));
});
