/** Review findings: request parsing, the HTTP server, limits, the response cache, subscriptions, memory, reset. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { connect } from 'node:net';
import { createHash } from 'node:crypto';
import { apiKey, createClient } from '@exponentialcms/client';
import { DEFAULT_SCHEMA, createMockServer, startMockServer } from '../src/index.js';
import { setPath } from '../src/server.js';
import { urlHost } from '../src/http.js';
import { BASE, READ_KEY, WRITE_KEY, clientOf, codes, demoMock, demoSite, post } from './helpers.js';

const QUERY = 'query Menu { children(parentId: 60) { nodes { name } } }';

/** One raw HTTP exchange, so a request a fetch would refuse to send can be sent. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(text));
    let out = '';
    socket.on('data', (chunk) => (out += chunk.toString('utf8')));
    socket.on('end', () => resolve(out));
    socket.on('close', () => resolve(out));
    socket.on('error', reject);
    socket.setTimeout(3000, () => socket.destroy());
  });
}

test('multipart paths cannot reach a prototype: only variables.*, own properties, no __proto__/constructor/prototype', async () => {
  const target: Record<string, unknown> = JSON.parse('{"variables":{"f":null,"list":[null]}}') as Record<string, unknown>;
  assert.equal(setPath(target, '__proto__.polluted', 'x'), false);
  assert.equal(setPath(target, 'variables.__proto__.polluted', 'x'), false);
  assert.equal(setPath(target, 'variables.constructor.prototype.polluted', 'x'), false);
  assert.equal(setPath(target, 'query', 'x'), false);
  assert.equal(setPath(target, 'variables.missing', 'x'), false);
  assert.equal(setPath(target, 'variables.f', 'file'), true);
  assert.equal(setPath(target, 'variables.list.0', 'file'), true);
  assert.equal(setPath(target, 'variables.list.5', 'file'), false);
  assert.deepEqual(target, { variables: { f: 'file', list: ['file'] } });

  const mock = demoMock();
  const form = new FormData();
  form.set('operations', JSON.stringify({ query: 'mutation ($f: Upload!) { uploadImage(parentId: 2, file: $f) { status } }', variables: { f: null } }));
  form.set('map', JSON.stringify({ 0: ['variables.f'], 1: ['__proto__.polluted'], 2: ['variables.__proto__.polluted'], 3: ['variables.constructor.prototype.polluted'] }));
  for (const field of ['0', '1', '2', '3']) form.set(field, new File(['x'], 'a.jpg', { type: 'image/jpeg' }));
  const response = await mock.fetch(`${BASE}/api/graphql`, { method: 'POST', headers: { Authorization: `Bearer ${WRITE_KEY}` }, body: form });
  assert.deepEqual(((await response.json()) as { data: unknown }).data, { uploadImage: { status: 'PUBLISHED' } });
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  assert.equal((Object.prototype as unknown as Record<string, unknown>)['polluted'], undefined);
});

test('the HTTP server: TRACE is 405, a target that is not a path 400, a strange Host header changes nothing', async () => {
  const server = await startMockServer({ site: demoSite() });
  try {
    assert.match(await raw(server.port, 'TRACE /api/graphql HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 405/);
    assert.match(await raw(server.port, 'GET http://evil.example/api/graphql HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 400/);
    const odd = await raw(server.port, `GET /api/graphql?query=${encodeURIComponent('{ siteaccess { name } }')} HTTP/1.1\r\nHost: [bad host\r\nConnection: close\r\n\r\n`);
    // Node refuses a malformed Host itself (400) or the mock answers; either way the server lives on
    assert.match(odd, /^HTTP\/1\.1 (200|400)/);
    const data = await createClient({ url: server.url }).request('{ siteaccess { name } }');
    assert.deepEqual(data, { siteaccess: { name: 'site' } });
    assert.equal(server.mock.lastRequest?.url.startsWith(server.url), true);
  } finally {
    await server.close();
  }
});

test('a body over maxBodyBytes is refused with 413, in fetch and over HTTP', async () => {
  const mock = demoMock({ maxBodyBytes: 200 });
  const big = { query: `{ siteaccess { name } }${' '.repeat(400)}` };
  const answer = await post(mock, big);
  assert.equal(answer.status, 413);
  assert.ok(answer.headers.get('X-RateLimit-Limit'));
  assert.equal((await post(mock, { query: '{ siteaccess { name } }' })).status, 200);
  assert.equal(mock.bodyLimit('multipart/form-data; boundary=x'), 33_554_432);
  const server = await startMockServer({ maxBodyBytes: 200 });
  try {
    const response = await fetch(`${server.url}/api/graphql`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(big) });
    assert.equal(response.status, 413);
  } finally {
    await server.close();
  }
});

test('the response cache of persisted queries: MISS then HIT, ETag and 304, Cache-Control, BYPASS, expiry', async () => {
  const mock = demoMock({ persistedQueries: { menu: QUERY, me: '{ currentUser { name } }', broken: '{ node { id } }' } });
  const get = (id: string, headers: Record<string, string> = {}): Promise<Response> => mock.fetch(`${BASE}/api/graphql?id=${id}`, { headers });
  const first = await get('menu');
  assert.equal(first.headers.get('X-GraphQL-Cache'), 'MISS');
  assert.equal(first.headers.get('Cache-Control'), 'public, max-age=0, must-revalidate');
  const etag = first.headers.get('ETag') ?? '';
  assert.match(etag, /^"[0-9a-f]{32}"$/);
  const body = await first.text();
  assert.deepEqual(Object.keys((JSON.parse(body) as { extensions: object }).extensions), ['schemaHash']);
  const second = await get('menu');
  assert.equal(second.headers.get('X-GraphQL-Cache'), 'HIT');
  assert.equal(await second.text(), body);
  assert.equal(second.headers.get('ETag'), etag);
  assert.notEqual(second.headers.get('X-Request-Id'), first.headers.get('X-Request-Id'));
  assert.ok(second.headers.get('X-Exponential-Cache-Tags')?.startsWith('ez-all pl60'));
  const notModified = await get('menu', { 'If-None-Match': etag });
  assert.equal(notModified.status, 304);
  assert.equal(await notModified.text(), '');
  // by hash too, and POST
  const hash = createHash('sha256').update(QUERY).digest('hex');
  assert.equal((await post(mock, { id: hash })).headers.get('X-GraphQL-Cache'), 'HIT');
  // signed in: its own entry, private
  const signed = await get('menu', { Authorization: `Bearer ${READ_KEY}` });
  assert.equal(signed.headers.get('X-GraphQL-Cache'), 'MISS');
  assert.equal(signed.headers.get('Cache-Control'), 'private, no-cache');
  // an answer that names a signed-in user, or has errors, is not kept
  assert.equal((await get('me', { Authorization: `Bearer ${READ_KEY}` })).headers.get('X-GraphQL-Cache'), 'BYPASS');
  assert.equal((await get('broken')).headers.get('X-GraphQL-Cache'), 'BYPASS');
  // ad-hoc: a weak ETag, no X-GraphQL-Cache, no shared cache
  const adhoc = await post(mock, { query: QUERY });
  assert.match(adhoc.headers.get('ETag') ?? '', /^W\/"/);
  assert.equal(adhoc.headers.get('X-GraphQL-Cache'), null);
  assert.equal(adhoc.headers.get('Cache-Control'), 'private, no-store');
  // a change of content expires it
  await clientOf(mock, { key: WRITE_KEY }).request('mutation { updateContent(id: 51, fields: [{ identifier: "title", value: "Changed" }]) { status } }');
  const after = await get('menu');
  assert.equal(after.headers.get('X-GraphQL-Cache'), 'MISS');
  assert.match(await after.text(), /Changed/);
  const off = demoMock({ persistedQueries: { menu: QUERY }, responseCache: false });
  assert.equal((await off.fetch(`${BASE}/api/graphql?id=menu`)).headers.get('X-GraphQL-Cache'), null);
});

test('subscription limits answer 429 SUBSCRIPTION_LIMIT; the idle timeout and the max duration end a stream', async () => {
  for (const [option, name] of [['maxSubscriptionsPerUser', 'MaxSubscriptionsPerUser'], ['maxSubscriptionsPerAddress', 'MaxSubscriptionsPerAddress'], ['maxSubscriptions', 'MaxSubscriptions']] as const) {
    const mock = demoMock({ heartbeatSeconds: 0, [option]: 1 });
    const open = (): Promise<Response> =>
      mock.fetch(`${BASE}/api/graphql/subscribe`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${READ_KEY}` }, body: JSON.stringify({ query: 'subscription { contentEvents { event } }' }) });
    const first = await open();
    assert.equal(first.status, 200);
    const second = await open();
    assert.equal(second.status, 429, name);
    const json = (await second.json()) as Record<string, unknown>;
    assert.deepEqual(codes(json), ['SUBSCRIPTION_LIMIT']);
    assert.match(JSON.stringify(json), new RegExp(name));
    assert.equal(mock.openSubscriptions, 1);
    mock.closeSubscriptions();
    assert.equal(mock.openSubscriptions, 0);
    await first.body?.cancel();
  }

  const idle = demoMock({ heartbeatSeconds: 0, subscriptionIdleTimeout: 0.05 });
  const stream = await idle.fetch(`${BASE}/api/graphql/subscribe`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${READ_KEY}` }, body: JSON.stringify({ query: 'subscription { contentEvents { event } }' }) });
  // the timers of a stream do not keep a process alive (unref): this test waits on its own
  const [text] = await Promise.all([stream.text(), new Promise((r) => setTimeout(r, 150))]);
  assert.equal(text, ': subscribed\n\n');
  assert.equal(idle.openSubscriptions, 0);
  const short = demoMock({ heartbeatSeconds: 0, subscriptionMaxDuration: 0.05 });
  const ended = await short.fetch(`${BASE}/api/graphql/subscribe`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${READ_KEY}` }, body: JSON.stringify({ query: 'subscription { contentEvents { event } }' }) });
  const [endedText] = await Promise.all([ended.text(), new Promise((r) => setTimeout(r, 150))]);
  assert.equal(endedText, ': subscribed\n\n');
});

test('rate limit headers on every answer; refused requests count; a key in the address is refused', async () => {
  const mock = demoMock({ rateLimit: { anonymous: 3 } });
  const unknown = await post(mock, { query: '{ siteaccess { name } }' }, { Authorization: 'Bearer expk_nosuch' });
  assert.equal(unknown.status, 401);
  assert.equal(unknown.headers.get('X-RateLimit-Remaining'), '2');
  const scope = await post(mock, { query: '{ siteaccess { name } }' }, { Authorization: 'Bearer expk_scope_read_only' });
  assert.equal(scope.status, 403);
  assert.ok(scope.headers.get('X-RateLimit-Limit'));
  const broken = await post(mock, 'not json');
  assert.equal(broken.status, 400);
  assert.equal(broken.headers.get('X-RateLimit-Remaining'), '0');
  assert.equal((await post(mock, { query: '{ siteaccess { name } }' })).status, 429);
  const keyed = await demoMock().fetch(`${BASE}/api/graphql?query=${encodeURIComponent('{ siteaccess { name } }')}&key=${READ_KEY}`);
  assert.equal(keyed.status, 401);
  assert.match(await keyed.text(), /Authorization header/);
  // an OAuth token in the token parameter (an EventSource cannot send headers)
  const token = await demoMock().fetch(`${BASE}/api/graphql?query=${encodeURIComponent('{ currentUser { signedInBy } }')}&token=oauth-token-1`);
  assert.deepEqual(((await token.json()) as { data: unknown }).data, { currentUser: { signedInBy: 'token' } });
});

test('memory stays bounded: the request log, the journal, automatic persisted queries, rate counters', async () => {
  const mock = demoMock({ maxRequests: 3, maxEvents: 2, maxPersistedQueries: 1, maxRateCounters: 2 });
  for (let i = 0; i < 5; i++) await post(mock, { query: '{ siteaccess { name } }' }, { 'X-Forwarded-For': `10.0.0.${i}` });
  assert.equal(mock.requests.length, 3);
  for (let i = 0; i < 4; i++) mock.emitEvent({ event: 'clear' });
  assert.deepEqual(mock.events().map((e) => e.seq), [3, 4]);
  const store = async (query: string): Promise<void> => {
    await post(mock, { query, extensions: { persistedQuery: { version: 1, sha256Hash: createHash('sha256').update(query).digest('hex') } } }, { Authorization: `Bearer ${READ_KEY}` });
  };
  await store('{ siteaccess { name } }');
  await store('{ translations { code } }');
  const old = await post(mock, { extensions: { persistedQuery: { version: 1, sha256Hash: createHash('sha256').update('{ siteaccess { name } }').digest('hex') } } });
  assert.deepEqual(codes(old.json), ['PERSISTED_QUERY_NOT_FOUND']);
});

test('reset(): keys and persisted queries as constructed, subscriptions closed at once, event positions keep counting', async () => {
  const mock = demoMock({ heartbeatSeconds: 0, persistedQueries: { menu: QUERY } });
  mock.addKey({ key: 'expk_added' });
  mock.persist('{ translations { code } }', 'added');
  mock.emitEvent({ event: 'clear' });
  const stream = await mock.fetch(`${BASE}/api/graphql/subscribe`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${READ_KEY}` }, body: JSON.stringify({ query: 'subscription { contentEvents { event } }' }) });
  assert.equal(mock.openSubscriptions, 1);
  mock.reset();
  assert.equal(mock.openSubscriptions, 0);
  await stream.body?.cancel();
  assert.equal((await post(mock, { query: '{ siteaccess { name } }' }, { Authorization: 'Bearer expk_added' })).status, 401);
  assert.deepEqual(codes((await mock.fetch(`${BASE}/api/graphql?id=added`).then((r) => r.json())) as Record<string, unknown>), ['PERSISTED_QUERY_NOT_FOUND']);
  assert.equal((await mock.fetch(`${BASE}/api/graphql?id=menu`)).status, 200);
  assert.equal(mock.emitEvent({ event: 'clear' }).seq, 2);
});

test('an event that cannot be sent does not stall the stream', async () => {
  const mock = createMockServer({
    schema: `${DEFAULT_SCHEMA}\nscalar Big\nextend type ContentEvent { big: Big }\n`,
    heartbeatSeconds: 0,
    anonymousSubscriptions: true,
    // a BigInt cannot be written as JSON: the payload of this event fails
    resolvers: { ContentEvent: { big: (source) => ((source as { objectId: number | null }).objectId === 666 ? BigInt(1) : null) } },
  });
  const client = createClient({ url: BASE, fetch: mock.fetch });
  const controller = new AbortController();
  const seen: (number | null)[] = [];
  const done = (async () => {
    for await (const event of client.subscribe<{ contentEvents: { objectId: number | null; big: null } }>('subscription { contentEvents(events: [mutation]) { objectId big } }', undefined, { signal: controller.signal })) {
      seen.push(event.data.contentEvents.objectId);
      controller.abort();
    }
  })();
  while (mock.openSubscriptions === 0) await new Promise((r) => setTimeout(r, 2));
  mock.emitEvent({ event: 'mutation', objectId: 666 });
  mock.emitEvent({ event: 'mutation', objectId: 667 });
  await done;
  assert.deepEqual(seen, [667]);
});

test('webhooks are signed without the client at run time; the client stays an optional peer', async () => {
  for (const file of await readdir('src')) {
    assert.doesNotMatch(await readFile(`src/${file}`, 'utf8'), /^(import|export)[^\n]*from '@exponentialcms\/client'/m, file);
  }
  const pkg = JSON.parse(await readFile('package.json', 'utf8')) as { peerDependenciesMeta: Record<string, { optional: boolean }> };
  assert.equal(pkg.peerDependenciesMeta['@exponentialcms/client']?.optional, true);
  const mock = demoMock();
  await createClient({ url: BASE, fetch: mock.fetch, auth: apiKey(WRITE_KEY) }).request('mutation { hideContent(nodeId: 64) { status } }');
  const { verifyWebhook } = await import('@exponentialcms/client');
  const [delivery] = await mock.webhooks.deliver(() => new Response(null, { status: 204 }), { secret: 's3cret', kinds: ['hide'] });
  assert.ok(delivery);
  assert.deepEqual(await verifyWebhook({ secret: 's3cret', timestamp: delivery.request.headers['X-Exponential-Timestamp'], signature: delivery.request.headers['X-Exponential-Signature'], body: delivery.request.body }), { ok: true });
});

test('startMockServer addresses: IPv6 in brackets, a wildcard host as the loopback', () => {
  assert.equal(urlHost('127.0.0.1'), '127.0.0.1');
  assert.equal(urlHost('0.0.0.0'), '127.0.0.1');
  assert.equal(urlHost('::'), '[::1]');
  assert.equal(urlHost('::1'), '[::1]');
  assert.equal(urlHost('fe80::1'), '[fe80::1]');
  assert.equal(urlHost('localhost'), 'localhost');
});
