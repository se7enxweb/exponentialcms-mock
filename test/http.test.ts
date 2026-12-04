import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ExponentialGraphQLError,
  ExponentialHttpError,
  ExponentialNetworkError,
  ExponentialRateLimitError,
  ExponentialShieldChallengeError,
  ExponentialTimeoutError,
  createClient,
} from '@exponentialcms/client';
import { createMockServer, startMockServer } from '../src/index.js';
import { BASE, READ_KEY, WRITE_KEY, clientOf, codes, demoMock, demoSite, post } from './helpers.js';
import { createHash } from 'node:crypto';

test('the headers of an answer: content type, no shared cache, schema hash, request id, rate limits', async () => {
  const mock = demoMock();
  const { status, headers, json } = await post(mock, { query: '{ siteaccess { name } }' });
  assert.equal(status, 200);
  assert.equal(headers.get('Content-Type'), 'application/json; charset=UTF-8');
  assert.equal(headers.get('Cache-Control'), 'private, no-store');
  assert.equal(headers.get('X-GraphQL-Schema'), mock.schemaHash);
  assert.match(mock.schemaHash, /^[0-9a-f]{12}$/);
  assert.equal(headers.get('X-Request-Id'), (json['extensions'] as { requestId: string }).requestId);
  assert.equal(headers.get('X-RateLimit-Limit'), '120');
  assert.equal(headers.get('X-RateLimit-Remaining'), '119');
  assert.ok(Number(headers.get('X-RateLimit-Reset')) > 0);
});

test('a body that is not JSON, and variables that are not an object, answer 400 BAD_USER_INPUT', async () => {
  const mock = demoMock();
  const broken = await post(mock, 'not json');
  assert.equal(broken.status, 400);
  assert.deepEqual(broken.json, { errors: [{ message: 'The body is not a JSON object.', extensions: { code: 'BAD_USER_INPUT' } }] });
  const vars = await post(mock, { query: '{ siteaccess { name } }', variables: [1] });
  assert.equal(vars.status, 400);
  assert.deepEqual(codes(vars.json), ['BAD_USER_INPUT']);
  const unknownPath = await mock.fetch(`${BASE}/api/other`);
  assert.equal(unknownPath.status, 404);
});

test('GET with the query in the address, application/graphql, and a form', async () => {
  const mock = demoMock();
  const get = await mock.fetch(`${BASE}/api/graphql?query=${encodeURIComponent('{ siteaccess { name } }')}`);
  assert.deepEqual(((await get.json()) as { data: unknown }).data, { siteaccess: { name: 'site' } });
  const raw = await mock.fetch(`${BASE}/api/graphql/`, { method: 'POST', headers: { 'Content-Type': 'application/graphql' }, body: '{ node(id: 2) { id } }' });
  assert.deepEqual(((await raw.json()) as { data: unknown }).data, { node: { id: 1 } });
  const form = await mock.fetch(`${BASE}/api/graphql`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ query: 'query ($id: Int) { node(id: $id) { id } }', variables: '{"id":60}' }).toString() });
  assert.deepEqual(((await form.json()) as { data: unknown }).data, { node: { id: 50 } });
});

test('keys: unknown 401 invalid_token, another siteaccess 401, a scope without graphql:read 403', async () => {
  const mock = demoMock();
  const unknown = await post(mock, { query: '{ siteaccess { name } }' }, { Authorization: 'Bearer expk_nosuchkey' });
  assert.equal(unknown.status, 401);
  assert.deepEqual(unknown.json, { error: 'invalid_token' });
  assert.match(unknown.headers.get('WWW-Authenticate') ?? '', /invalid_token/);
  const limited = await post(mock, { query: '{ siteaccess { name } }' }, { Authorization: 'Bearer expk_ger_only' });
  assert.equal(limited.status, 401);
  const allowed = await post(mock, { query: '{ siteaccess { name } }' }, { Authorization: 'Bearer expk_ger_only', 'X-Siteaccess': 'ger' });
  assert.deepEqual(allowed.json['data'], { siteaccess: { name: 'ger' } });
  const scope = await post(mock, { query: '{ siteaccess { name } }' }, { Authorization: 'Bearer expk_scope_read_only' });
  assert.equal(scope.status, 403);
  await assert.rejects(clientOf(mock, { key: 'expk_nosuchkey' }).request('{ siteaccess { name } }'), (error: unknown) => error instanceof ExponentialHttpError && error.status === 401);
});

test('a siteaccess where the API is off answers 404 DISABLED', async () => {
  const mock = createMockServer({ siteaccesses: [{ name: 'site' }, { name: 'intranet', enabled: false }] });
  const { status, json } = await post(mock, { query: '{ siteaccess { name } }' }, { 'X-Siteaccess': 'intranet' });
  assert.equal(status, 404);
  assert.deepEqual(codes(json), ['DISABLED']);
});

test('persisted queries: by name and SHA-256 with GET and POST, PERSISTED_QUERY_NOT_FOUND, persisted only', async () => {
  const query = 'query Menu($parent: Int!) { children(parentId: $parent) { nodes { name } } }';
  const hash = createHash('sha256').update(query).digest('hex');
  const mock = demoMock({ persistedQueries: { menu: query }, persistedQueriesOnly: 'anonymous' });
  const client = clientOf(mock);
  const byName = await client.persisted<{ children: { nodes: { name: string }[] } }>('menu', { parent: 60 });
  assert.deepEqual(byName.data.children.nodes.map((n) => n.name), ['Second story', 'Hello world']);
  assert.equal(mock.lastRequest?.method, 'GET');
  assert.equal(mock.lastRequest?.persistedId, 'menu');
  const byHash = await client.persisted('menu', { parent: 2 }, { method: 'POST' });
  assert.equal(byHash.status, 200);
  assert.equal((await client.persisted<{ children: unknown }>(hash, { parent: 60 })).status, 200);
  await assert.rejects(client.persisted('nosuch'), (error: unknown) => error instanceof ExponentialGraphQLError && error.hasCode('PERSISTED_QUERY_NOT_FOUND') && error.errors[0]?.message === 'PersistedQueryNotFound');
  await assert.rejects(client.request('{ siteaccess { name } }'), (error: unknown) => error instanceof ExponentialGraphQLError && error.hasCode('PERSISTED_QUERY_REQUIRED'));
  // a signed-in request may still send its own queries
  assert.deepEqual(await clientOf(mock, { key: READ_KEY }).request('{ siteaccess { name } }'), { siteaccess: { name: 'site' } });
  const off = demoMock({ persistedQueriesEnabled: false });
  await assert.rejects(clientOf(off).persisted('menu'), (error: unknown) => error instanceof ExponentialGraphQLError && error.hasCode('PERSISTED_QUERY_NOT_SUPPORTED'));
});

test("automatic persisted queries, as Apollo Client sends them", async () => {
  const mock = demoMock();
  const query = '{ node(id: 60) { name } }';
  const hash = createHash('sha256').update(query).digest('hex');
  const extensions = { persistedQuery: { version: 1, sha256Hash: hash } };
  const first = await post(mock, { extensions });
  assert.deepEqual(codes(first.json), ['PERSISTED_QUERY_NOT_FOUND']);
  // anonymous: run, but not stored
  const anonymous = await post(mock, { query, extensions });
  assert.deepEqual(anonymous.json['data'], { node: { name: 'News' } });
  assert.deepEqual(codes((await post(mock, { extensions })).json), ['PERSISTED_QUERY_NOT_FOUND']);
  // signed in: stored, then found by the hash alone
  await post(mock, { query, extensions }, { Authorization: `Bearer ${READ_KEY}` });
  assert.deepEqual((await post(mock, { extensions })).json['data'], { node: { name: 'News' } });
  const wrong = await post(mock, { query: '{ siteaccess { name } }', extensions });
  assert.deepEqual(codes(wrong.json), ['BAD_USER_INPUT']);
});

test('rate limits: 429 RATE_LIMITED with Retry-After once a window is used up', async () => {
  const mock = demoMock({ rateLimit: { anonymous: 2, windowSeconds: 60 } });
  assert.equal((await post(mock, { query: '{ siteaccess { name } }' })).headers.get('X-RateLimit-Remaining'), '1');
  await post(mock, { query: '{ siteaccess { name } }' });
  const limited = await post(mock, { query: '{ siteaccess { name } }' });
  assert.equal(limited.status, 429);
  assert.deepEqual(codes(limited.json), ['RATE_LIMITED']);
  assert.ok(Number(limited.headers.get('Retry-After')) > 0);
  // a key counts on its own
  assert.equal((await post(mock, { query: '{ siteaccess { name } }' }, { Authorization: `Bearer ${READ_KEY}` })).status, 200);
  const none = demoMock({ rateLimit: false });
  assert.equal((await post(none, { query: '{ siteaccess { name } }' })).headers.get('X-RateLimit-Limit'), null);
});

test('faults: the client retries 503s, 429 with Retry-After, network errors and timeouts, and never a mutation', async () => {
  const mock = demoMock();
  const client = clientOf(mock);
  mock.faults.serverError({ status: 503, times: 2 });
  assert.deepEqual(await client.request('{ siteaccess { name } }'), { siteaccess: { name: 'site' } });
  assert.equal(mock.requests.length, 3);
  assert.deepEqual(mock.requests.map((r) => r.fault), ['status', 'status', undefined]);

  mock.reset();
  mock.faults.rateLimit({ retryAfter: 0 });
  assert.deepEqual(await client.request('{ siteaccess { name } }'), { siteaccess: { name: 'site' } });
  mock.faults.rateLimit({ retryAfter: 60, times: 3 });
  await assert.rejects(client.request('{ siteaccess { name } }'), ExponentialRateLimitError);
  mock.faults.clear();

  mock.faults.networkError({ times: 3 });
  await assert.rejects(client.request('{ siteaccess { name } }'), ExponentialNetworkError);
  assert.equal(mock.faults.pending(), 0);

  const quick = createClient({ url: BASE, fetch: mock.fetch, timeoutMs: 30, retry: false });
  mock.faults.timeout();
  await assert.rejects(quick.request('{ siteaccess { name } }'), ExponentialTimeoutError);
  mock.faults.delay(5);
  assert.deepEqual(await quick.request('{ siteaccess { name } }'), { siteaccess: { name: 'site' } });

  mock.faults.shieldChallenge();
  await assert.rejects(client.request('{ siteaccess { name } }'), ExponentialShieldChallengeError);

  mock.faults.respond(200, '<html>maintenance</html>', { headers: { 'Content-Type': 'text/html' } });
  await assert.rejects(client.request('{ siteaccess { name } }'), (error: unknown) => (error as { kind?: string }).kind === 'invalid-response');

  // a mutation that may have run is not sent twice
  mock.reset();
  const writer = clientOf(mock, { key: WRITE_KEY });
  mock.faults.serverError({ status: 503 });
  await assert.rejects(writer.request('mutation { hideContent(nodeId: 61) { status } }'), ExponentialHttpError);
  assert.equal(mock.requests.length, 1);
});

test('faults can match an end point or a request', async () => {
  const mock = demoMock();
  mock.faults.serverError({ status: 502, endpoint: 'subscribe' });
  mock.faults.serverError({ status: 500, match: (request) => request.headers.get('X-Siteaccess') === 'ger' });
  assert.equal((await post(mock, { query: '{ siteaccess { name } }' })).status, 200);
  assert.equal((await post(mock, { query: '{ siteaccess { name } }' }, { 'X-Siteaccess': 'ger' })).status, 500);
  assert.equal(mock.faults.pending(), 1);
});

test('the request log and the assertions', async () => {
  const mock = demoMock();
  const client = clientOf(mock);
  await client.request('query Page($id: Int) { node(id: $id) { name } }', { id: 60 }, { operationName: 'Page' });
  const record = mock.assertRequested({ operationName: 'Page', variables: { id: 60 }, query: /node\(id: \$id\)/ }, 1)[0];
  assert.equal(record?.status, 200);
  assert.deepEqual(record?.cacheTags, ['ez-all', 'c50', 'ct1', 's1', 'l60', 'pl2', 'p2', 'p60']);
  assert.deepEqual(record?.user, { id: 10, signedInBy: 'anonymous' });
  assert.equal(record?.siteaccess, 'site');
  assert.equal(mock.lastRequest, record);
  mock.assertNotRequested({ operationName: 'Other' });
  assert.throws(() => mock.assertRequested({ operationName: 'Other' }), /Expected at least 1 request/);
  assert.throws(() => mock.assertNotRequested({ operationName: 'Page' }), /Expected no request/);
  mock.reset();
  assert.equal(mock.requests.length, 0);
});

test('reset() brings the site back as it was given', async () => {
  const mock = demoMock();
  await clientOf(mock, { key: WRITE_KEY }).request('mutation { deleteContent(nodeId: 61) { status } }');
  assert.equal(mock.store.node(61), undefined);
  mock.reset();
  assert.equal(mock.store.node(61)?.objectId, 51);
  assert.deepEqual(mock.events(), []);
});

test('startMockServer: the same API over HTTP, with network errors dropping the connection', async () => {
  const server = await startMockServer({ site: demoSite(), keys: [{ key: WRITE_KEY, scopes: ['graphql:read', 'graphql:write'] }] });
  try {
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const client = createClient({ url: server.url, retry: { attempts: 2, baseDelayMs: 1, maxDelayMs: 10 } });
    const data = await client.execute<{ node: { name: string } }>('{ node(urlAlias: "news") { name } }');
    assert.equal(data.data.node.name, 'News');
    assert.deepEqual(data.cacheTags, ['ez-all', 'c50', 'ct1', 's1', 'l60', 'pl2', 'p2', 'p60']);
    assert.equal(data.schemaHash, server.mock.schemaHash);
    server.mock.faults.networkError({ times: 2 });
    await assert.rejects(client.request('{ siteaccess { name } }'), ExponentialNetworkError);
    const upload = createClient({ url: server.url, auth: (await import('@exponentialcms/client')).apiKey(WRITE_KEY) });
    const created = await upload.request<{ uploadImage: { status: string } }>('mutation ($f: Upload!) { uploadImage(parentId: 2, file: $f) { status } }', { f: new File(['x'], 'a.jpg', { type: 'image/jpeg' }) });
    assert.equal(created.uploadImage.status, 'PUBLISHED');
  } finally {
    await server.close();
  }
});
