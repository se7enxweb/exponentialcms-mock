import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_USERS, createMockServer, mockSite, startMockServer, type MockServer, type MockServerOptions } from '../src/index.js';
import { BASE } from './helpers.js';

const API = `${BASE}/api/content/v1/commerce`;

/**
 * Shop (object 50, node 60) > Mug (51, node 61: 100.00 net, options), Tea (52, node 62: 11.90 incl. 19 %),
 * Hidden mug (53, node 63, hidden), Not a product (54, node 64).
 */
function commerceMock(options: MockServerOptions = {}): MockServer {
  return createMockServer({
    site: mockSite({ users: [...DEFAULT_USERS, { id: 30, login: 'buyer', name: 'Buyer' }, { id: 31, login: 'other', name: 'Other' }] }).folder({ name: 'Shop' }, (shop) =>
      shop
        .article({ title: 'Mug', intro: 'A mug from the harbour.' })
        .article({ title: 'Tea', intro: 'Green tea.' })
        .article({ title: 'Hidden mug', hidden: true })
        .article({ title: 'Not a product' }),
    ),
    keys: [
      { key: 'expk_edit', scopes: ['read', 'edit'], userId: 30 },
      { key: 'expk_read', scopes: ['read'], userId: 30 },
      { key: 'buyer-token', userId: 30 },
      { key: 'other-token', userId: 31 },
    ],
    commerce: {
      products: {
        51: { price: '100.00', vatIncluded: false, options: [{ attribute: 'size', id: 2, value: 'Large', additional: '10.00' }] },
        52: { price: '11.90', vatIncluded: true },
        53: { price: '5.00' },
      },
      discounts: { 31: 10 },
      rates: { USD: 1.1 },
    },
    ...options,
  });
}

async function call(mock: MockServer, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await mock.fetch(`${API}${path}`, {
    method,
    headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

const basketOf = (token: string): Record<string, string> => ({ 'X-Exponential-Basket': token });
type Line = { id: number; objectId: number; nodeId: number | null; count: number; unitIncVat: number; unitExVat: number; discountPercent: number; totalIncVat: number; options: unknown[] };
type Totals = { lines: number; quantity: number; totalIncVat: number; totalExVat: number; vat: number; shippingIncVat: number | null };

test('commerce.products and commerce.product: prices with and without VAT, options, 404 for anything else', async () => {
  const mock = commerceMock();
  const list = await call(mock, 'GET', '/products?parentNodeId=60&currency=usd');
  assert.equal(list.status, 200);
  assert.equal(list.json['total'], 2, 'the hidden product and content without a price are not listed');
  const items = list.json['items'] as { nodeId: number; objectId: number; name: string; price: Record<string, unknown>; hasOptions: boolean }[];
  assert.deepEqual(items.map((i) => i.name), ['Mug', 'Tea']);
  assert.equal(items[0]?.nodeId, 61);
  assert.equal(items[0]?.objectId, 51);
  assert.equal(items[0]?.hasOptions, true);
  assert.deepEqual(items[0]?.price, { currency: 'EUR', price: 100, incVat: 119, exVat: 100, vatPercent: 19, vatIncluded: false, discountPercent: 0, discountIncVat: 119, discountExVat: 100, hasDiscount: false, inCurrency: { currency: 'USD', incVat: 130.9, exVat: 110 } });
  assert.equal(items[1]?.price['exVat'], 10, '11.90 including 19 % is 10.00 without');
  assert.equal(list.headers.get('x-exponential-cache-tags'), 'p60');
  assert.equal((await call(mock, 'GET', '/products?q=TEA')).json['total'], 1);
  const detail = await call(mock, 'GET', '/products/61');
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.json['options'], [{ attributeId: 51001, identifier: 'size', type: 'ezoption', groups: [{ name: 'size', choices: [{ id: 2, value: 'Large', additionalPrice: 10 }] }] }]);
  assert.equal(detail.headers.get('x-exponential-cache-tags'), 'c51 l61');
  for (const node of ['/63', '/64', '/999']) {
    const r = await call(mock, 'GET', `/products${node}`);
    assert.equal(r.status, 404, node);
    assert.equal(r.json['code'], 'not_found');
    assert.equal(r.headers.get('content-type'), 'application/problem+json');
  }
  const bad = await call(mock, 'GET', '/products/abc');
  assert.equal(bad.status, 422);
  assert.equal(bad.json['code'], 'invalid');
  assert.deepEqual(bad.json['errors'], ['/nodeId: expected integer, got string']);
  assert.equal((await call(mock, 'GET', '/products?sort=price')).status, 422);
  // a signed-in customer sees the discount of the discount rules
  const discounted = await call(mock, 'GET', '/products/61', undefined, { Authorization: 'Bearer other-token' });
  assert.equal((discounted.json['price'] as Record<string, unknown>)['discountIncVat'], 107.1);
});

test('commerce.basket: an anonymous token, add, update, remove; the token is signed and needed', async () => {
  const mock = commerceMock();
  const created = await call(mock, 'POST', '/basket');
  assert.equal(created.status, 200);
  assert.equal(created.headers.get('cache-control'), 'private, no-store');
  const token = created.json['token'] as string;
  assert.match(token, /^[0-9a-f]{32}\.[0-9a-f]{32}$/);
  assert.deepEqual(created.json['lines'], []);
  // without the token: 401 basket_token_required; a forged one: 401 basket_token_invalid
  const without = await call(mock, 'POST', '/basket/lines', { nodeId: 61 });
  assert.equal(without.status, 401);
  assert.equal(without.json['code'], 'basket_token_required');
  const forged = await call(mock, 'POST', '/basket/lines', { nodeId: 61 }, basketOf(`${token.slice(0, 33)}${'0'.repeat(32)}`));
  assert.equal(forged.json['code'], 'basket_token_invalid');
  assert.equal(forged.status, 401);
  // the read without a token is an empty basket
  assert.deepEqual((await call(mock, 'GET', '/basket')).json['lines'], []);

  const added = await call(mock, 'POST', '/basket/lines', { nodeId: 61, quantity: 2, options: { 51001: 2 } }, basketOf(token));
  assert.equal(added.status, 200);
  assert.equal(added.json['token'], null, 'the token is answered once');
  const line = (added.json['lines'] as Line[])[0] as Line;
  assert.equal(line.nodeId, 61);
  assert.equal(line.objectId, 51);
  assert.equal(line.unitExVat, 110);
  assert.equal(line.unitIncVat, 130.9);
  assert.equal(line.totalIncVat, 261.8);
  assert.deepEqual(line.options, [{ name: 'size', value: 'Large', additionalPrice: 10 }]);
  assert.equal(added.json['currency'], 'EUR');
  assert.equal(added.json['vatKnown'], true);
  assert.deepEqual(added.json['vat'], [{ vatPercent: 19, totalExVat: 220, totalIncVat: 261.8, vat: 41.8 }]);
  // the same product with the same options is counted up
  const again = await call(mock, 'POST', '/basket/lines', { nodeId: 61, options: { 51001: 2 } }, basketOf(token));
  assert.equal(((again.json['lines'] as Line[])[0] as Line).count, 3);
  const tea = await call(mock, 'POST', '/basket/lines', { nodeId: 62 }, basketOf(token));
  assert.deepEqual(tea.json['totals'], { lines: 2, quantity: 4, totalIncVat: 404.6, totalExVat: 340, vat: 64.6, shippingIncVat: null, shippingExVat: null });

  const updated = await call(mock, 'PATCH', `/basket/lines/${line.id}`, { quantity: 1 }, basketOf(token));
  assert.equal(((updated.json['lines'] as Line[])[0] as Line).count, 1);
  const removed = await call(mock, 'DELETE', `/basket/lines/${line.id}`, undefined, basketOf(token));
  assert.equal((removed.json['lines'] as Line[]).length, 1);
  const zero = await call(mock, 'PATCH', `/basket/lines/${((removed.json['lines'] as Line[])[0] as Line).id}`, { quantity: 0 }, basketOf(token));
  assert.deepEqual(zero.json['lines'], []);
  // a line of another basket, refusals of the input, a product that is not one
  const other = (await call(mock, 'POST', '/basket')).json['token'] as string;
  const otherLine = ((await call(mock, 'POST', '/basket/lines', { nodeId: 62 }, basketOf(other))).json['lines'] as Line[])[0] as Line;
  const notMine = await call(mock, 'DELETE', `/basket/lines/${otherLine.id}`, undefined, basketOf(token));
  assert.equal(notMine.status, 404);
  assert.equal(notMine.json['code'], 'not_found');
  const invalid = await call(mock, 'POST', '/basket/lines', { nodeId: 61, quantity: 0, price: 1 }, basketOf(token));
  assert.equal(invalid.status, 422);
  assert.deepEqual(invalid.json['errors'], ['/quantity: less than 1', '/price: not allowed here']);
  assert.equal((await call(mock, 'POST', '/basket/lines', { nodeId: 64 }, basketOf(token))).status, 404);
  assert.equal((await call(mock, 'POST', '/basket/lines', { nodeId: 61, options: { 51001: 9 } }, basketOf(token))).status, 422);
  assert.equal((await call(mock, 'POST', '/basket/lines', '{nope', basketOf(token))).status, 400);
});

test('commerce.checkout: start, confirm placed; the token answers basket_gone afterwards; empty, cancel, running', async () => {
  const mock = commerceMock();
  const token = (await call(mock, 'POST', '/basket')).json['token'] as string;
  const empty = await call(mock, 'POST', '/checkout', { firstName: 'Ada', lastName: 'Example', email: 'ada@example.test' }, basketOf(token));
  assert.equal(empty.status, 409);
  assert.equal(empty.json['code'], 'basket_empty');
  await call(mock, 'POST', '/basket/lines', { nodeId: 61 }, basketOf(token));
  assert.equal((await call(mock, 'POST', '/checkout/confirm', undefined, basketOf(token))).json['code'], 'no_checkout');
  const missing = await call(mock, 'POST', '/checkout', { firstName: 'Ada' }, basketOf(token));
  assert.equal(missing.status, 422);
  assert.deepEqual(missing.json['errors'], ['/: missing lastName', '/: missing email']);
  const account = { firstName: 'Ada', lastName: 'Example', email: 'ada@example.test', street1: 'Harbour Road 1', zip: '10115', city: 'Berlin', country: 'DE' };
  const review = await call(mock, 'POST', '/checkout', account, basketOf(token));
  assert.equal(review.status, 200);
  assert.equal(review.json['status'], 'review');
  assert.equal(review.json['totalIncVat'], 119);
  assert.equal((review.json['account'] as Record<string, string>)['city'], 'Berlin');
  assert.equal((review.json['account'] as Record<string, string>)['phone'], '');
  const orderId = review.json['orderId'] as number;
  // the basket during the checkout
  const basket = await call(mock, 'GET', '/basket', undefined, basketOf(token));
  assert.equal(basket.json['checkoutOrderId'], orderId);
  const running = await call(mock, 'POST', '/basket/lines', { nodeId: 62 }, basketOf(token));
  assert.equal(running.status, 409);
  assert.equal(running.json['code'], 'checkout_running');
  // cancel gives the basket back, start again reuses nothing of the old order
  const cancelled = await call(mock, 'POST', '/checkout/cancel', undefined, basketOf(token));
  assert.equal(cancelled.json['checkoutOrderId'], null);
  assert.equal(mock.commerceOrders().length, 0);
  await call(mock, 'POST', '/checkout', account, basketOf(token));
  const placed = await call(mock, 'POST', '/checkout/confirm', undefined, basketOf(token));
  assert.equal(placed.json['status'], 'placed');
  assert.equal(placed.json['redirectUrl'], null);
  const gone = await call(mock, 'GET', '/basket', undefined, basketOf(token));
  assert.equal(gone.status, 404);
  assert.equal(gone.json['code'], 'basket_gone');
  const [stored] = mock.commerceOrders();
  assert.equal(stored?.temporary, false);
  assert.equal(stored?.totalIncVat, 119);
});

test('commerce.checkout: a payment gateway answers payment with its https address; guest checkout can be off', async () => {
  const mock = commerceMock({ commerce: { products: { 51: { price: '100.00' } }, payment: { redirectUrl: 'https://pay.example.test/session' }, shipping: { cost: '5.00', vatPercent: 19 } } });
  const token = (await call(mock, 'POST', '/basket')).json['token'] as string;
  const added = await call(mock, 'POST', '/basket/lines', { nodeId: 61 }, basketOf(token));
  assert.equal((added.json['totals'] as Totals).shippingIncVat, 5.95);
  assert.equal((added.json['totals'] as Totals).totalIncVat, 124.95);
  const review = await call(mock, 'POST', '/checkout', { firstName: 'Ada', lastName: 'Example', email: 'ada@example.test' }, basketOf(token));
  assert.deepEqual(review.json['orderItems'], [{ type: 'shipping', description: 'Shipping', priceIncVat: 5.95, priceExVat: 5, vatPercent: 19 }]);
  const paying = await call(mock, 'POST', '/checkout/confirm', undefined, basketOf(token));
  assert.equal(paying.json['status'], 'payment');
  assert.equal(paying.json['redirectUrl'], `https://pay.example.test/session?order=${String(paying.json['orderId'])}`);
  // until the gateway's callback the order is temporary and the basket stays in the checkout
  assert.equal((await call(mock, 'GET', '/basket', undefined, basketOf(token))).json['checkoutOrderId'], paying.json['orderId']);
  assert.equal(mock.completeCommercePayment(paying.json['orderId'] as number), true);
  assert.equal((await call(mock, 'GET', '/basket', undefined, basketOf(token))).json['code'], 'basket_gone');
  assert.equal(mock.commerceOrders()[0]?.status, 'Paid');

  const http = commerceMock({ commerce: { products: { 51: { price: '1.00' } }, payment: { redirectUrl: 'http://pay.example.test/' } } });
  const t2 = (await call(http, 'POST', '/basket')).json['token'] as string;
  await call(http, 'POST', '/basket/lines', { nodeId: 61 }, basketOf(t2));
  await call(http, 'POST', '/checkout', { firstName: 'A', lastName: 'B', email: 'a@example.test' }, basketOf(t2));
  const noAddress = await call(http, 'POST', '/checkout/confirm', undefined, basketOf(t2));
  assert.equal(noAddress.json['status'], 'payment');
  assert.equal(noAddress.json['redirectUrl'], null, 'only an https address is answered');

  const members = commerceMock({ commerce: { products: { 51: { price: '1.00' } }, guestCheckout: false } });
  const t3 = (await call(members, 'POST', '/basket')).json['token'] as string;
  await call(members, 'POST', '/basket/lines', { nodeId: 61 }, basketOf(t3));
  const refused = await call(members, 'POST', '/checkout', { firstName: 'A', lastName: 'B', email: 'a@example.test' }, basketOf(t3));
  assert.equal(refused.status, 401);
  assert.equal(refused.json['code'], 'sign_in_required');
});

test('commerce: a signed-in user has one basket; a token sent along is merged into it and gone', async () => {
  const mock = commerceMock();
  const buyer = { Authorization: 'Bearer buyer-token' };
  const token = (await call(mock, 'POST', '/basket')).json['token'] as string;
  await call(mock, 'POST', '/basket/lines', { nodeId: 62, quantity: 2 }, basketOf(token));
  const own = await call(mock, 'POST', '/basket', undefined, buyer);
  assert.equal(own.json['token'], null, 'a signed-in user gets no token');
  await call(mock, 'POST', '/basket/lines', { nodeId: 61 }, buyer);
  const merged = await call(mock, 'GET', '/basket', undefined, { ...buyer, ...basketOf(token) });
  assert.deepEqual((merged.json['lines'] as Line[]).map((l) => [l.objectId, l.count]), [[51, 1], [52, 2]]);
  assert.equal((await call(mock, 'GET', '/basket', undefined, basketOf(token))).json['code'], 'basket_gone');
  // another user's basket is their own; a key needs the scope edit to change
  assert.deepEqual((await call(mock, 'GET', '/basket', undefined, { Authorization: 'Bearer other-token' })).json['lines'], []);
  const scope = await call(mock, 'POST', '/basket/lines', { nodeId: 61 }, { Authorization: 'Bearer expk_read' });
  assert.equal(scope.status, 403);
  assert.equal(scope.json['code'], 'insufficient_scope');
  assert.equal((await call(mock, 'GET', '/basket', undefined, { Authorization: 'Bearer expk_read' })).status, 200);
  assert.equal((await call(mock, 'GET', '/basket', undefined, { Authorization: 'Bearer nope' })).json['code'], 'unauthorized');
  // a user without shop/buy, an anonymous user when the anonymous role has none
  assert.equal((await call(commerceMock({ commerce: { noBuy: [30] } }), 'POST', '/basket', undefined, buyer)).json['code'], 'forbidden');
  const closed = await call(commerceMock({ commerce: { anonymousBuy: false } }), 'POST', '/basket');
  assert.equal(closed.status, 401);
  assert.equal(closed.json['code'], 'unauthorized');
});

test('commerce.orders and commerce.order: the requester\'s own completed orders only', async () => {
  const mock = commerceMock();
  const other = { Authorization: 'Bearer other-token' };
  await call(mock, 'POST', '/basket/lines', { nodeId: 61, quantity: 2 }, other);
  const line = ((await call(mock, 'GET', '/basket', undefined, other)).json['lines'] as Line[])[0] as Line;
  assert.equal(line.discountPercent, 10, 'the discount rule of the user');
  assert.equal(line.unitIncVat, 107.1);
  await call(mock, 'POST', '/checkout', { firstName: 'O', lastName: 'Ther', email: 'o@example.test' }, other);
  const placed = await call(mock, 'POST', '/checkout/confirm', undefined, other);
  const orderId = placed.json['orderId'] as number;
  const list = await call(mock, 'GET', '/orders', undefined, other);
  assert.equal(list.status, 200);
  assert.equal(list.json['total'], 1);
  assert.equal((list.json['items'] as { status: string }[])[0]?.status, 'Pending');
  const detail = await call(mock, 'GET', `/orders/${orderId}`, undefined, other);
  assert.equal(detail.json['totalIncVat'], 214.2);
  assert.equal((detail.json['history'] as unknown[]).length, 1);
  assert.ok(!JSON.stringify(detail.json).includes('o@example.test'), 'an order is answered without the e-mail address');
  assert.equal((await call(mock, 'GET', `/orders/${orderId}`, undefined, { Authorization: 'Bearer buyer-token' })).status, 404);
  const anonymous = await call(mock, 'GET', '/orders');
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.json['code'], 'unauthorized');
  // the signed-in user's basket after the order is a new, empty one
  assert.deepEqual((await call(mock, 'GET', '/basket', undefined, other)).json['lines'], []);
});

test('commerce.wishlist: signed-in users, once per product, with the price now', async () => {
  const mock = commerceMock();
  const buyer = { Authorization: 'Bearer buyer-token' };
  assert.equal((await call(mock, 'GET', '/wishlist')).status, 401);
  await call(mock, 'POST', '/wishlist/items', { nodeId: 61 }, buyer);
  const twice = await call(mock, 'POST', '/wishlist/items', { nodeId: 61 }, buyer);
  const items = twice.json['items'] as { id: number; nodeId: number; count: number; price: { incVat: number } }[];
  assert.equal(items.length, 1);
  assert.equal(items[0]?.nodeId, 61);
  assert.equal(items[0]?.count, 1, 'the count the kernel answers (item_count, 1 when added)');
  assert.equal(items[0]?.price.incVat, 119);
  assert.deepEqual((await call(mock, 'DELETE', `/wishlist/items/${String(items[0]?.id)}`, undefined, buyer)).json['items'], []);
  assert.equal((await call(mock, 'DELETE', '/wishlist/items/999', undefined, buyer)).status, 404);
});

test('commerce: an unused basket expires after the session timeout; off without the option', async () => {
  let now = Date.parse('2026-12-05T10:00:00Z');
  const mock = commerceMock({ now: () => new Date(now), commerce: { products: { 51: { price: '1.00' } }, sessionTimeout: 60 } });
  const token = (await call(mock, 'POST', '/basket')).json['token'] as string;
  now += 30_000;
  assert.equal((await call(mock, 'GET', '/basket', undefined, basketOf(token))).status, 200);
  now += 59_000;
  assert.equal((await call(mock, 'GET', '/basket', undefined, basketOf(token))).status, 200, 'each use keeps it');
  now += 61_000;
  assert.equal((await call(mock, 'GET', '/basket', undefined, basketOf(token))).json['code'], 'basket_gone');
  const off = createMockServer({ site: mockSite() });
  assert.equal((await off.fetch(`${API}/products`)).status, 404);
});

test('commerce: the catalogue of the option shop when the option commerce names none', async () => {
  const mock = createMockServer({ site: mockSite().article({ title: 'Mug' }), shop: { products: { 50: { price: '10.00' } }, payment: { gateway: 'hosted', redirectUrl: 'https://pay.example.test/' } }, commerce: true });
  const listed = await call(mock, 'GET', '/products');
  assert.equal(((listed.json['items'] as { price: { incVat: number } }[])[0])?.price.incVat, 11.9);
  assert.equal(mock.commerce?.payment?.redirectUrl, 'https://pay.example.test/');
});

test('commerce over HTTP: PATCH and DELETE of the contract reach the mock through its socket', async () => {
  const server = await startMockServer({ site: mockSite().article({ title: 'Mug' }), commerce: { products: { 50: { price: '10.00' } } } });
  try {
    const api = `${server.url}/api/content/v1/commerce`;
    const json = { 'Content-Type': 'application/json' };
    const token = ((await (await fetch(`${api}/basket`, { method: 'POST' })).json()) as { token: string }).token;
    const added = (await (await fetch(`${api}/basket/lines`, { method: 'POST', headers: { ...json, ...basketOf(token) }, body: JSON.stringify({ nodeId: 60 }) })).json()) as { lines: Line[] };
    const line = added.lines[0] as Line;
    const patched = await fetch(`${api}/basket/lines/${line.id}`, { method: 'PATCH', headers: { ...json, ...basketOf(token) }, body: JSON.stringify({ quantity: 2 }) });
    assert.equal(patched.status, 200);
    assert.equal(((await patched.json()) as { lines: Line[] }).lines[0]?.count, 2);
    const deleted = await fetch(`${api}/basket/lines/${line.id}`, { method: 'DELETE', headers: basketOf(token) });
    assert.equal(deleted.status, 200);
    assert.deepEqual(((await deleted.json()) as { lines: Line[] }).lines, []);
  } finally {
    await server.close();
  }
});
