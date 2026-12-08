import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, createWebhookReceiver, verifyWebhook, webhookResponse, apiKey, type ContentEvent } from '@exponentialcms/client';
import { purgeTags, startMockServer, webhookBody } from '../src/index.js';
import { BASE, WRITE_KEY, clientOf, demoMock, demoSite } from './helpers.js';

const SECRET = 'test-signing-secret';

test('every mutation notes its events in the journal', async () => {
  const mock = demoMock();
  const writer = clientOf(mock, { key: WRITE_KEY });
  await writer.request('mutation { createContent(parentId: 60, classIdentifier: "article", fields: [{ identifier: "title", value: "New" }]) { contentId } }');
  await writer.request('mutation { hideContent(nodeId: 61) { status } }');
  const events = mock.events();
  assert.deepEqual(events.map((e) => [e.event, e.mutation]), [['publish', null], ['mutation', 'createContent'], ['hide', null], ['mutation', 'hideContent']]);
  const publish = events[0];
  assert.equal(publish?.classIdentifier, 'article');
  assert.equal(publish?.name, 'New');
  assert.deepEqual(publish?.parentNodeIds, [60]);
  assert.match(publish?.id ?? '', /^\d+-[0-9a-f]{8}$/);
  assert.deepEqual(mock.events(['hide']).map((e) => e.nodeIds), [[61]]);
  mock.assertEvents([{ event: 'publish' }, { event: 'hide', objectId: 51 }]);
  assert.throws(() => mock.assertEvents([{ event: 'delete' }]), /Expected an event/);
});

test('webhooks: signed as the kernel signs them, received by the client receiver, duplicates and forgeries refused', async () => {
  const mock = demoMock();
  const writer = clientOf(mock, { key: WRITE_KEY });
  await writer.request('mutation { updateContent(id: 51, fields: [{ identifier: "title", value: "Changed" }]) { status } }');
  await writer.request('mutation { moveContent(nodeId: 62, newParentId: 64) { status } }');
  const purged: string[][] = [];
  const receiver = createWebhookReceiver({ secret: SECRET, invalidate: (tags) => void purged.push(tags) });
  const handler = async (request: Request): Promise<Response> => webhookResponse(await receiver(request));

  const deliveries = await mock.webhooks.deliver(handler, { secret: SECRET, kinds: ['update', 'move'] });
  assert.deepEqual(deliveries.map((d) => [d.event, d.status]), [['update', 204], ['move', 204]]);
  // the kernel's purge tags (purgeTags in the body): the parents' lists (pl, l, p), every node of the paths (p), search (dq)
  assert.deepEqual(purged, [
    ['c51', 'l61', 'pl60', 'l60', 'p60', 'p2', 'p61', 'dq'],
    ['c52', 'l62', 'pl64', 'l64', 'p64', 'pl60', 'l60', 'p60', 'p2', 'p62', 'dq'],
  ]);
  // nothing new: nothing sent
  assert.deepEqual(await mock.webhooks.deliver(handler, { secret: SECRET }), []);

  const first = deliveries[0];
  assert.ok(first);
  assert.equal(first.request.headers['X-Exponential-Event'], 'update');
  assert.equal(first.request.headers['X-Exponential-Webhook'], 'mock');
  assert.match(first.request.headers['X-Exponential-Signature'] ?? '', /^sha256=[0-9a-f]{64}$/);
  const body = JSON.parse(first.request.body) as { data: { contentEvent: ContentEvent }; extensions: Record<string, unknown> };
  assert.deepEqual(Object.keys(body.data.contentEvent), ['id', 'event', 'time', 'objectId', 'remoteId', 'version', 'classIdentifier', 'name', 'language', 'languages', 'nodeIds', 'mainNodeId', 'parentNodeIds', 'oldParentNodeId', 'newParentNodeId', 'mutation', 'migration', 'objectIds', 'purgeTags']);
  assert.deepEqual(body.extensions, { schema: 'exp-graphql-webhook/1', webhook: 'mock', delivery: first.deliveryId, attempt: 1 });
  assert.deepEqual(
    await verifyWebhook({ secret: SECRET, timestamp: first.request.headers['X-Exponential-Timestamp'], signature: first.request.headers['X-Exponential-Signature'], body: first.request.body }),
    { ok: true },
  );

  // the same delivery again is a duplicate; a forged one and an old one are refused
  const event = mock.events(['update'])[0];
  assert.ok(event);
  const forged = await mock.webhooks.deliver(handler, { secret: SECRET, events: [event], signWith: 'wrong-secret' });
  assert.equal(forged[0]?.status, 401);
  const stale = await mock.webhooks.deliver(handler, { secret: SECRET, events: [event], timestamp: Math.floor(Date.now() / 1000) - 3600 });
  assert.equal(stale[0]?.status, 401);
  const ping = await mock.webhooks.ping(handler, { secret: SECRET });
  assert.equal(ping.status, 204);
  assert.equal(ping.event, 'ping');
});

test('webhooks to a URL go through fetch; the body is the documented payload', async () => {
  const mock = demoMock();
  await clientOf(mock, { key: WRITE_KEY }).request('mutation { hideContent(nodeId: 61) { status } }');
  const seen: { url: string; body: string; headers: Record<string, string> }[] = [];
  const fakeFetch = async (url: string, init: RequestInit): Promise<Response> => {
    seen.push({ url, body: String(init.body), headers: init.headers as Record<string, string> });
    return new Response(null, { status: 500 });
  };
  const out = await mock.webhooks.deliver('https://front.example.com/api/revalidate', { secret: SECRET, fetch: fakeFetch, webhook: 'front', attempt: 3 });
  // an end point without Events[] gets every kind of the kernel but clear: the hide and the mutation
  assert.deepEqual(out.map((d) => d.event), ['hide', 'mutation']);
  assert.equal(out[0]?.ok, false);
  assert.equal(seen[0]?.url, 'https://front.example.com/api/revalidate');
  assert.equal(seen[0]?.headers['X-Exponential-Webhook'], 'front');
  const event = mock.events(['hide'])[0];
  assert.ok(event);
  assert.equal(seen[0]?.body, webhookBody(event, 'front', out[0]?.deliveryId ?? '', 3));
  const request = await mock.webhooks.request(event, { secret: SECRET });
  assert.equal(request.method, 'POST');
  assert.equal(request.headers.get('X-Exponential-Event'), 'hide');
});

test('a clear event reaches only who names it; a package kind keeps its fields', async () => {
  const mock = demoMock();
  mock.emitEvent({ event: 'clear', data: { scope: 'content' } });
  mock.emitEvent({ event: 'shop.order.paid', data: { orderId: 812, currency: 'EUR' } });
  const purged: string[][] = [];
  const receiver = createWebhookReceiver({ secret: SECRET, invalidate: (tags) => void purged.push(tags) });
  const handler = async (request: Request): Promise<Response> => webhookResponse(await receiver(request));
  assert.deepEqual(await mock.webhooks.deliver(handler, { secret: SECRET }), []);
  const named = await mock.webhooks.deliver(handler, { secret: SECRET, events: mock.events(['clear', 'shop.order.paid']) });
  assert.deepEqual(named.map((d) => d.status), [204, 204]);
  assert.deepEqual(purged, [['ez-all'], ['ez-all']]);
  assert.deepEqual((JSON.parse(named[1]?.request.body ?? '{}') as { data: { contentEvent: { data: unknown } } }).data.contentEvent.data, { orderId: 812, currency: 'EUR' });
});

test('subscriptions over SSE: the events a subscriber may read, with the selection run on each', async () => {
  const mock = demoMock({ heartbeatSeconds: 0 });
  const reader = createClient({ url: BASE, fetch: mock.fetch, auth: apiKey('expk_read_test') });
  const writer = clientOf(mock, { key: WRITE_KEY });
  const controller = new AbortController();
  const received: { id: string | undefined; data: { contentPublished: { event: string; objectId: number; content: { name: string } | null } } }[] = [];
  const done = (async () => {
    for await (const event of reader.subscribe<{ contentPublished: { event: string; objectId: number; content: { name: string } | null } }>(
      'subscription { contentPublished(classes: ["article"], parentId: 60) { event objectId content { name } } }',
      undefined,
      { signal: controller.signal },
    )) {
      received.push(event);
      if (received.length === 2) controller.abort();
    }
  })();
  while (mock.openSubscriptions === 0) await new Promise((r) => setTimeout(r, 2));
  await writer.request('mutation { createContent(parentId: 2, classIdentifier: "article", fields: [{ identifier: "title", value: "Elsewhere" }]) { status } }');
  await writer.request('mutation { createContent(parentId: 60, classIdentifier: "article", fields: [{ identifier: "title", value: "First" }]) { status } }');
  await writer.request('mutation { hideContent(nodeId: 61) { status } }');
  await writer.request('mutation { updateContent(id: 52, fields: [{ identifier: "title", value: "Second, changed" }]) { status } }');
  await done;
  assert.deepEqual(received.map((e) => [e.data.contentPublished.event, e.data.contentPublished.content?.name]), [['publish', 'First'], ['update', 'Second, changed']]);
  assert.match(received[0]?.id ?? '', /^1\.\d+$/);
  assert.equal(mock.openSubscriptions, 0);
});

test('subscriptions: Last-Event-ID replays what was missed; anonymous is FORBIDDEN unless allowed; a query is one next', async () => {
  const mock = demoMock({ heartbeatSeconds: 0 });
  const writer = clientOf(mock, { key: WRITE_KEY });
  await writer.request('mutation { hideContent(nodeId: 61) { status } }');
  await writer.request('mutation { revealContent(nodeId: 61) { status } }');
  const reader = createClient({ url: BASE, fetch: mock.fetch, auth: apiKey('expk_read_test') });
  const controller = new AbortController();
  const got: string[] = [];
  for await (const event of reader.subscribe<{ contentHidden: { event: string } }>('subscription { contentHidden { event } }', undefined, { signal: controller.signal, lastEventId: '1.0' })) {
    got.push(event.data.contentHidden.event);
    if (got.length === 2) controller.abort();
  }
  assert.deepEqual(got, ['hide', 'reveal']);

  const anonymous = await mock.fetch(`${BASE}/api/graphql/subscribe`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'subscription { contentEvents { event } }' }) });
  assert.equal(anonymous.status, 403);
  const open = demoMock({ anonymousSubscriptions: true, heartbeatSeconds: 0 });
  const once: unknown[] = [];
  for await (const event of createClient({ url: BASE, fetch: open.fetch }).subscribe('{ siteaccess { name } }')) once.push(event.data);
  assert.deepEqual(once, [{ siteaccess: { name: 'site' } }]);
});

test('closeSubscriptions ends a stream; the client reconnects with Last-Event-ID and misses nothing (over HTTP)', async () => {
  const server = await startMockServer({ site: demoSite(), anonymousSubscriptions: true, heartbeatSeconds: 0, keys: [{ key: WRITE_KEY, scopes: ['graphql:read', 'graphql:write'] }] });
  try {
    const reader = createClient({ url: server.url, retry: { attempts: 5, baseDelayMs: 1, maxDelayMs: 20 } });
    const writer = createClient({ url: server.url, auth: apiKey(WRITE_KEY) });
    const controller = new AbortController();
    const kinds: string[] = [];
    const done = (async () => {
      for await (const event of reader.subscribe<{ contentEvents: { event: string; name: string } }>('subscription { contentEvents(events: [update]) { event name } }', undefined, { signal: controller.signal })) {
        kinds.push(event.data.contentEvents.name);
        if (kinds.length === 1) {
          server.mock.closeSubscriptions();
          await writer.request('mutation { updateContent(id: 51, fields: [{ identifier: "title", value: "Two" }]) { status } }');
        }
        if (kinds.length === 2) controller.abort();
      }
    })();
    while (server.mock.openSubscriptions === 0) await new Promise((r) => setTimeout(r, 2));
    await writer.request('mutation { updateContent(id: 51, fields: [{ identifier: "title", value: "One" }]) { status } }');
    await done;
    assert.deepEqual(kinds, ['One', 'Two']);
    const subscribes = server.mock.findRequests({ path: '/api/graphql/subscribe' });
    assert.ok(subscribes.length >= 2);
    assert.match(subscribes[subscribes.length - 1]?.headers['last-event-id'] ?? '', /^1\.\d+$/);
  } finally {
    await server.close();
  }
});

test('recipient-only events: only the listed users hear them; anonymous never; webhooks never carry them', async () => {
  const mock = demoMock({ heartbeatSeconds: 0, anonymousSubscriptions: true, keys: [{ key: 'expk_ada', scopes: ['graphql:read'], userId: 14 }, { key: 'expk_bob', scopes: ['graphql:read'], userId: 15 }] });
  const listen = (auth: ReturnType<typeof apiKey> | undefined, count: number) => {
    const controller = new AbortController();
    const got: string[] = [];
    const done = (async () => {
      const client = createClient({ url: BASE, fetch: mock.fetch, ...(auth ? { auth } : {}) });
      for await (const event of client.subscribe<{ contentEvents: { mutation: string } }>('subscription { contentEvents(events: [mutation]) { mutation } }', undefined, { signal: controller.signal })) {
        got.push(event.data.contentEvents.mutation);
        if (got.length === count) controller.abort();
      }
    })();
    return { got, done };
  };
  const ada = listen(apiKey('expk_ada'), 1);
  const bob = listen(apiKey('expk_bob'), 2);
  const anonymous = listen(undefined, 1);
  while (mock.openSubscriptions < 3) await new Promise((r) => setTimeout(r, 2));
  const private_ = mock.emitEvent({ event: 'mutation', mutation: 'forBob', recipients: [15] });
  mock.emitEvent({ event: 'mutation', mutation: 'forEveryone' });
  await Promise.all([ada.done, bob.done, anonymous.done]);
  assert.deepEqual(ada.got, ['forEveryone']);
  assert.deepEqual(bob.got, ['forBob', 'forEveryone']);
  assert.deepEqual(anonymous.got, ['forEveryone']);
  assert.deepEqual(private_.recipients, [15]);
  const sent: string[] = [];
  await mock.webhooks.deliver(async (request) => {
    sent.push(await request.text());
    return new Response(null, { status: 204 });
  }, { secret: SECRET, kinds: ['mutation'] });
  assert.equal(sent.length, 1);
  assert.ok(sent.every((body) => !body.includes('forBob')), 'no recipient-only event in a webhook');
});

test('notification.created (feature set notifications): its recipient alone hears it, with id, type, source, reference; never a public recipient', async () => {
  const mock = demoMock({ heartbeatSeconds: 0, anonymousSubscriptions: true, keys: [{ key: 'expk_ada', scopes: ['graphql:read'], userId: 14 }, { key: 'expk_bob', scopes: ['graphql:read'], userId: 15 }] });
  const query = 'subscription { contentEvents(events: [notification_created, mutation]) { event mutation data { name value } } }';
  type Got = { contentEvents: { event: string; mutation: string | null; data: { name: string; value: string | null }[] } };
  const listen = (auth: ReturnType<typeof apiKey> | undefined, count: number) => {
    const controller = new AbortController();
    const got: Got['contentEvents'][] = [];
    const raw: string[] = [];
    const done = (async () => {
      const client = createClient({ url: BASE, fetch: mock.fetch, ...(auth ? { auth } : {}) });
      for await (const event of client.subscribe<Got>(query, undefined, { signal: controller.signal })) {
        got.push(event.data.contentEvents);
        raw.push(JSON.stringify(event));
        if (got.length === count) controller.abort();
      }
    })();
    return { got, raw, done };
  };
  const ada = listen(apiKey('expk_ada'), 1);
  const bob = listen(apiKey('expk_bob'), 2);
  const anonymous = listen(undefined, 1);
  while (mock.openSubscriptions < 3) await new Promise((r) => setTimeout(r, 2));
  mock.notify(15, { id: 7, type: 'sandbox.test', source: 'shop', reference: 'order/42' });
  mock.emitEvent({ event: 'mutation', mutation: 'forEveryone' });
  await Promise.all([ada.done, bob.done, anonymous.done]);
  assert.deepEqual(bob.got[0], { event: 'notification_created', mutation: null, data: [{ name: 'id', value: '7' }, { name: 'type', value: 'sandbox.test' }, { name: 'source', value: 'shop' }, { name: 'reference', value: 'order/42' }] });
  assert.deepEqual(ada.got.map((e) => e.event), ['mutation']);
  assert.deepEqual(anonymous.got.map((e) => e.event), ['mutation']);
  assert.ok(bob.raw.every((text) => !/recipient/i.test(text)), 'the recipient is no field of the event');
  assert.throws(() => mock.emitEvent({ event: 'notification.created', data: { id: 1, type: 't', source: 's', reference: 'r' } }), /exactly one recipient/);
  const sent: string[] = [];
  await mock.webhooks.deliver(async (request) => {
    sent.push(await request.text());
    return new Response(null, { status: 204 });
  }, { secret: SECRET, kinds: ['notification.created', 'mutation'] });
  assert.equal(sent.length, 1);
  assert.ok(sent.every((body) => !body.includes('notification.created')), 'no webhook carries a notification');
});

test('purgeTags: as the kernel computes them, in the webhook body and on the subscription field', async () => {
  const mock = demoMock();
  const writer = clientOf(mock, { key: WRITE_KEY });
  await writer.request('mutation { updateContent(id: 51, fields: [{ identifier: "title", value: "Changed" }]) { status } }');
  const [update] = mock.events(['update']);
  assert.ok(update);
  assert.deepEqual(purgeTags(update), ['c51', 'l61', 'pl60', 'l60', 'p60', 'p2', 'p61', 'dq']);
  const body = JSON.parse(webhookBody(update, 'front', 'd1', 1)) as { data: { contentEvent: Record<string, unknown> } };
  assert.deepEqual(body.data.contentEvent['purgeTags'], purgeTags(update));
  assert.equal(body.data.contentEvent['pathStrings'], undefined, 'the paths stay out of the public event');
  // a cache clear, a package's kind with its own tags, and a kind that changes no content
  assert.deepEqual(purgeTags(mock.emitEvent({ event: 'clear', data: { scope: 'content' } })), ['ez-all']);
  assert.deepEqual(purgeTags(mock.emitEvent({ event: 'layout.publish', tags: ['lay12'], data: { layoutId: 12 } })), ['lay12']);
  assert.deepEqual(purgeTags(mock.emitEvent({ event: 'ping' })), []);
});
