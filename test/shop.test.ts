import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExponentialGraphQLError, type ExponentialClient } from '@exponentialcms/client';
import { DEFAULT_USERS, createMockServer, mockSite, type MockServerOptions, type MockShopOptions } from '../src/index.js';
import { clientOf, post } from './helpers.js';

const MONEY = 'currency minor fractionDigits amount';
const BASKET = `id currency country itemCount quoteId items { id contentId name quantity price { vatPercent discountPercent source unitGross { ${MONEY} } } lineNet { ${MONEY} } lineGross { ${MONEY} } }
  vat { percent net { ${MONEY} } vat { ${MONEY} } gross { ${MONEY} } } shipping { id gross { ${MONEY} } } totalNet { ${MONEY} } totalGross { ${MONEY} } notices { code itemId }`;

const SHOP: MockShopOptions = {
  products: {
    100: { price: '100.00', vatIncluded: false, options: [{ attribute: 'size', id: 2, value: 'Large', additional: '10.00' }] },
    101: { price: '19.99', vatIncluded: true, category: 2, prices: { USD: '21.50' } },
    102: { price: '5.00', vatPercent: 7 },
  },
  vatRules: [
    { country: '*', vatPercent: 19 },
    { country: 'AT', vatPercent: 20 },
    { country: 'DE', categories: [2], vatPercent: 7 },
  ],
  shipping: [
    { id: 'dhl', name: 'DHL', cost: { EUR: '4.90' }, vatPercent: 19, freeFrom: { EUR: '200.00' } },
    { id: 'us', name: 'US Mail', countries: ['US'], cost: { EUR: '20.00' }, vatPercent: 0 },
  ],
  discounts: { 21: 10 },
  companies: [
    {
      id: 1,
      name: 'Acme',
      vatId: 'DE123456789',
      priceList: 'acme',
      approvalLimit: { EUR: '500.00' },
      members: [
        { userId: 30, role: 'BUYER' },
        { userId: 31, role: 'APPROVER' },
        { userId: 32, role: 'ADMIN' },
      ],
    },
  ],
  priceLists: { acme: { 100: { EUR: '80.00' } } },
};

const USERS = [
  ...DEFAULT_USERS,
  { id: 20, login: 'ada', name: 'Ada' },
  { id: 21, login: 'bob', name: 'Bob' },
  { id: 30, login: 'buyer', name: 'Buyer' },
  { id: 31, login: 'approver', name: 'Approver' },
  { id: 32, login: 'cadmin', name: 'Company Admin' },
];

const ACCOUNT = { firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', street1: 'Main 1', zip: '10115', place: 'Berlin', country: 'DE' };

function shopMock(options: MockServerOptions = {}) {
  return createMockServer({
    site: mockSite({ users: USERS })
      .article({ id: 100, title: 'Shirt' })
      .article({ id: 101, title: 'Book' })
      .article({ id: 102, title: 'Pen' })
      .article({ id: 103, title: 'Not for sale' })
      .folder({ id: 104, name: 'Staff', sectionId: 6 }),
    keys: [20, 21, 30, 31, 32].map((userId) => ({ key: `token-${userId}`, userId, scopes: ['graphql:read', 'graphql:write'] })),
    shop: SHOP,
    ...options,
  });
}

function reasonOf(error: unknown): string | undefined {
  if (!(error instanceof ExponentialGraphQLError)) return undefined;
  const ext = error.errors[0]?.extensions ?? {};
  return String(ext['reason'] ?? ext['code']);
}

async function create(client: ExponentialClient, country?: string): Promise<{ token: string | null; basket: Record<string, unknown> }> {
  const data = await client.request<{ basketCreate: { token: string | null; basket: Record<string, unknown> } }>(
    `mutation($country: String) { basketCreate(country: $country) { token basket { ${BASKET} } } }`,
    { country: country ?? null },
  );
  return data.basketCreate;
}

async function add(client: ExponentialClient, token: string | null, contentId: number, quantity = 1, options: unknown = null) {
  return (
    await client.request<{ basketAddItem: { items: { id: number; lineGross: { amount: string } }[]; totalGross: { amount: string; minor: number }; itemCount: number; vat: { percent: number }[] } }>(
      `mutation($token: String, $contentId: Int!, $quantity: Int!, $options: [BasketOptionInput!]) { basketAddItem(token: $token, contentId: $contentId, quantity: $quantity, options: $options) { ${BASKET} } }`,
      { token, contentId, quantity, options },
    )
  ).basketAddItem;
}

test('shop: the schema has the shop pieces only with the option, and anonymous basket mutations pass', async () => {
  const plain = createMockServer({});
  assert.equal(plain.schema.getMutationType()?.getFields()['basketCreate'], undefined);
  const mock = shopMock();
  assert.ok(mock.schema.getMutationType()?.getFields()['checkout']);
  const { token, basket } = await create(clientOf(mock));
  assert.match(token ?? '', /^[A-Za-z0-9_-]{43}$/);
  assert.equal(basket['itemCount'], 0);
  // a kernel mutation beside an open field is still refused for anonymous callers
  const mixed = await post(mock, { query: 'mutation { basketCreate { token } deleteContent(id: 100) { __typename } }' });
  assert.equal((mixed.json['errors'] as { extensions: { code: string } }[])[0]?.extensions.code, 'FORBIDDEN');
  assert.equal(mixed.json['data'] ?? null, null);
});

test('shop: prices are computed by the server, with VAT per country, discounts and multi prices', async () => {
  const mock = shopMock();
  const anon = clientOf(mock);
  const price = async (client: ExponentialClient, contentId: number, country: string | null, currency: string | null = null) =>
    (await client.request<{ productPrice: { vatPercent: number; unitGross: { amount: string }; unitNet: { amount: string }; unitGrossDiscounted: { amount: string }; source: string } | null }>(
      `query($id: Int!, $country: String, $currency: String) { productPrice(contentId: $id, country: $country, currency: $currency) { vatPercent source unitGross { ${MONEY} } unitNet { ${MONEY} } unitGrossDiscounted { ${MONEY} } } }`,
      { id: contentId, country, currency },
    )).productPrice;
  assert.deepEqual(await price(anon, 100, null), { vatPercent: 19, source: 'PRICE', unitGross: { currency: 'EUR', minor: 11900, fractionDigits: 2, amount: '119.00' }, unitNet: { currency: 'EUR', minor: 10000, fractionDigits: 2, amount: '100.00' }, unitGrossDiscounted: { currency: 'EUR', minor: 11900, fractionDigits: 2, amount: '119.00' } });
  assert.equal((await price(anon, 100, 'AT'))?.unitGross.amount, '120.00');
  // the book: inc. VAT, category 2 is 7 % in Germany
  const book = await price(anon, 101, 'DE');
  assert.equal(book?.vatPercent, 7);
  assert.equal(book?.unitGross.amount, '19.99');
  assert.equal(book?.unitNet.amount, '18.68');
  assert.equal((await price(anon, 101, null, 'USD'))?.source, 'MULTI_PRICE');
  // a fixed VAT type ignores the rules
  assert.equal((await price(anon, 102, 'AT'))?.vatPercent, 7);
  // Bob has 10 % discount
  assert.equal((await price(clientOf(mock, { key: 'token-21' }), 100, null))?.unitGrossDiscounted.amount, '107.10');
  // the company's price list
  const listed = await price(clientOf(mock, { key: 'token-30' }), 100, null);
  assert.equal(listed?.source, 'PRICE_LIST');
  assert.equal(listed?.unitNet.amount, '80.00');
  // not a product, unreadable, unknown content: null
  assert.equal(await price(anon, 103, null), null);
  assert.equal(await price(anon, 104, null), null);
  assert.equal(await price(anon, 999, null), null);
  await assert.rejects(price(anon, 100, 'XX'), (e) => reasonOf(e) === 'UNKNOWN_COUNTRY');
  const many = await anon.request<{ productPrices: { contentId: number }[] }>('{ productPrices(contentIds: [100, 103, 101]) { contentId } }');
  assert.deepEqual(many.productPrices.map((p) => p.contentId), [100, 101]);
});

test('shop: an anonymous basket by token: add, merge lines, update, remove, VAT lines, shipping', async () => {
  const mock = shopMock();
  const anon = clientOf(mock);
  const { token } = await create(anon, 'DE');
  await add(anon, token, 100, 1, [{ attribute: 'size', optionId: 2 }]);
  await add(anon, token, 101, 2);
  const basket = await add(anon, token, 101, 1);
  assert.equal(basket.itemCount, 4);
  assert.equal(basket.items.length, 2);
  // shirt large: 110 net * 1.19 = 130.90; books 3 * 19.99 = 59.97
  assert.deepEqual(basket.items.map((i) => i.lineGross.amount), ['130.90', '59.97']);
  assert.equal(basket.totalGross.amount, '190.87');
  assert.deepEqual(basket.vat.map((v) => v.percent), [7, 19]);
  await assert.rejects(add(anon, token, 100, 1, [{ attribute: 'size', optionId: 9 }]), (e) => reasonOf(e) === 'UNKNOWN_OPTION');
  await assert.rejects(add(anon, token, 100, 0), (e) => reasonOf(e) === 'QUANTITY');
  await assert.rejects(add(anon, token, 100, 1000), (e) => reasonOf(e) === 'QUANTITY');
  await assert.rejects(add(anon, token, 103), (e) => reasonOf(e) === 'NOT_A_PRODUCT');
  await assert.rejects(add(anon, token, 104), (e) => reasonOf(e) === 'NOT_FOUND');
  // shipping: dhl for DE, not us
  const methods = await anon.request<{ shippingMethods: { id: string; gross: { amount: string } }[] }>('query($t: String) { shippingMethods(token: $t) { id gross { amount } } }', { t: token });
  assert.deepEqual(methods.shippingMethods, [{ id: 'dhl', gross: { amount: '5.83' } }]);
  await assert.rejects(anon.request('mutation($t: String) { basketSetShipping(token: $t, methodId: "us") { id } }', { t: token }), (e) => reasonOf(e) === 'UNKNOWN_SHIPPING');
  const shipped = await anon.request<{ basketSetShipping: { totalGross: { amount: string } } }>('mutation($t: String) { basketSetShipping(token: $t, methodId: "dhl") { totalGross { amount } } }', { t: token });
  assert.equal(shipped.basketSetShipping.totalGross.amount, '196.70');
  const itemId = basket.items[1]?.id ?? 0;
  const updated = await anon.request<{ basketUpdateItem: { itemCount: number } }>('mutation($t: String, $i: Int!) { basketUpdateItem(token: $t, itemId: $i, quantity: 0) { itemCount } }', { t: token, i: itemId });
  assert.equal(updated.basketUpdateItem.itemCount, 1);
  await assert.rejects(anon.request('mutation($t: String) { basketRemoveItem(token: $t, itemId: 999) { id } }', { t: token }), (e) => reasonOf(e) === 'NOT_FOUND');
});

test('shop: tokens: unknown tokens are NOT_FOUND, a signed-in caller may not send one, baskets merge at sign-in', async () => {
  const mock = shopMock();
  const anon = clientOf(mock);
  const ada = clientOf(mock, { key: 'token-20' });
  await assert.rejects(add(anon, null, 100), (e) => reasonOf(e) === 'BASKET_NOT_FOUND');
  await assert.rejects(add(anon, 'x'.repeat(43), 100), (e) => reasonOf(e) === 'BASKET_NOT_FOUND');
  const read = await anon.request<{ basket: unknown }>('query { basket(token: "nope") { id } }');
  assert.equal(read.basket, null);
  const { token } = await create(anon);
  await add(anon, token, 100, 2);
  await assert.rejects(add(ada, token, 100), (e) => reasonOf(e) === 'TOKEN_NOT_EXPECTED');
  await add(ada, null, 100, 1);
  const merged = await ada.request<{ basketMerge: { items: { quantity: number }[] } }>('mutation($t: String!) { basketMerge(token: $t) { items { quantity } } }', { t: token });
  assert.deepEqual(merged.basketMerge.items.map((i) => i.quantity), [3]);
  // the token is spent
  await assert.rejects(add(anon, token, 100), (e) => reasonOf(e) === 'BASKET_NOT_FOUND');
  // the user's basket follows the user, not a token
  const again = await ada.request<{ basket: { itemCount: number } }>('{ basket { itemCount } }');
  assert.equal(again.basket.itemCount, 3);
});

test('shop: checkout re-prices, refuses a changed total, is idempotent, and orders are scoped to the caller', async () => {
  const mock = shopMock({ shop: { ...SHOP, payment: { gateway: 'stripe', redirectUrl: 'https://pay.example.com/checkout' } } });
  const ada = clientOf(mock, { key: 'token-20' });
  const bob = clientOf(mock, { key: 'token-21' });
  await add(ada, null, 100, 1);
  const CHECKOUT = `mutation($t: String, $a: CheckoutAccountInput!, $e: String!, $k: String!) { checkout(token: $t, account: $a, expectedTotal: $e, idempotencyKey: $k) { receiptToken payment { gateway redirectUrl } order { id status totalGross { amount } account { email } } } }`;
  // AT charges 20 %: the total the customer saw for DE is refused
  const refused = await ada.request(CHECKOUT, { t: null, a: { ...ACCOUNT, country: 'AT' }, e: '119.00', k: 'key-00000001' }).catch((e: unknown) => e);
  assert.equal(reasonOf(refused), 'PRICE_CHANGED');
  assert.equal((refused as ExponentialGraphQLError).errors[0]?.extensions?.['totalGross'] !== undefined, true);
  await assert.rejects(ada.request(CHECKOUT, { t: null, a: { ...ACCOUNT, email: 'no' }, e: '119.00', k: 'key-00000001' }), (e) => reasonOf(e) === 'ACCOUNT');
  const placed = await ada.request<{ checkout: { receiptToken: string; payment: { redirectUrl: string }; order: { id: number; status: string; account: { email: string } } } }>(CHECKOUT, { t: null, a: ACCOUNT, e: '119.00', k: 'key-00000002' });
  assert.equal(placed.checkout.order.status, 'AWAITING_PAYMENT');
  assert.equal(placed.checkout.payment.redirectUrl, `https://pay.example.com/checkout?order=${placed.checkout.order.id}`);
  assert.equal(placed.checkout.order.account.email, 'ada@example.com');
  // the same key answers the same order
  const repeated = await ada.request<{ checkout: { order: { id: number } } }>(CHECKOUT, { t: null, a: ACCOUNT, e: '119.00', k: 'key-00000002' });
  assert.equal(repeated.checkout.order.id, placed.checkout.order.id);
  assert.equal(mock.shopOrders().length, 1);
  // the basket is gone
  await assert.rejects(ada.request(CHECKOUT, { t: null, a: ACCOUNT, e: '0.00', k: 'key-00000003' }), (e) => reasonOf(e) === 'BASKET_NOT_FOUND');
  // IDOR: Bob cannot read Ada's order, and gets NOT_FOUND, not FORBIDDEN
  const id = placed.checkout.order.id;
  await assert.rejects(bob.request('query($id: Int!) { order(id: $id) { id } }', { id }), (e) => reasonOf(e) === 'NOT_FOUND');
  await assert.rejects(clientOf(mock).request('query($id: Int!) { order(id: $id) { id } }', { id }), (e) => reasonOf(e) === 'NOT_FOUND');
  const mine = await ada.request<{ myOrders: { totalCount: number } }>('{ myOrders { totalCount } }');
  assert.equal(mine.myOrders.totalCount, 1);
  assert.equal((await bob.request<{ myOrders: { totalCount: number } }>('{ myOrders { totalCount } }')).myOrders.totalCount, 0);
  // the receipt token opens it for anyone holding it
  const receipt = await clientOf(mock).request<{ orderByReceipt: { id: number; account: { email: string } } }>('query($r: String!) { orderByReceipt(receiptToken: $r) { id account { email } } }', { r: placed.checkout.receiptToken });
  assert.equal(receipt.orderByReceipt.id, id);
  await assert.rejects(clientOf(mock).request('query { orderByReceipt(receiptToken: "guess-guess-guess") { id } }'), (e) => reasonOf(e) === 'NOT_FOUND');
});

test('shop: an anonymous checkout with the token; the token ends with the order', async () => {
  const mock = shopMock();
  const anon = clientOf(mock);
  const { token } = await create(anon, 'DE');
  await add(anon, token, 102, 2);
  const placed = await anon.request<{ checkout: { order: { status: string; totalGross: { amount: string } }; payment: null } }>(
    'mutation($t: String, $a: CheckoutAccountInput!) { checkout(token: $t, account: $a, expectedTotal: "10.70", idempotencyKey: "anon-0001") { payment { gateway } order { status totalGross { amount } } } }',
    { t: token, a: ACCOUNT },
  );
  assert.equal(placed.checkout.order.status, 'PENDING');
  assert.equal(placed.checkout.payment, null);
  await assert.rejects(add(anon, token, 102), (e) => reasonOf(e) === 'BASKET_NOT_FOUND');
  const closed = shopMock({ shop: { ...SHOP, anonymousCheckout: false } });
  const c = clientOf(closed);
  const t2 = (await create(c)).token;
  await add(c, t2, 102);
  await assert.rejects(c.request('mutation($t: String, $a: CheckoutAccountInput!) { checkout(token: $t, account: $a, expectedTotal: "5.35", idempotencyKey: "anon-0002") { receiptToken } }', { t: t2, a: ACCOUNT }), (e) => reasonOf(e) === 'FORBIDDEN');
});

test('shop: B2B: company, approval above the limit by an approver (never the buyer), quotes', async () => {
  const mock = shopMock();
  const buyer = clientOf(mock, { key: 'token-30' });
  const approver = clientOf(mock, { key: 'token-31' });
  const admin = clientOf(mock, { key: 'token-32' });
  const company = await buyer.request<{ company: { name: string; role: string; approvalLimit: { amount: string }; members: unknown[] } }>('{ company { name role approvalLimit { amount } members { userId } } }');
  assert.deepEqual(company.company, { name: 'Acme', role: 'BUYER', approvalLimit: { amount: '500.00' }, members: [] });
  assert.equal((await admin.request<{ company: { members: unknown[] } }>('{ company { members { userId role } } }')).company.members.length, 3);
  // 7 shirts at the price list: 7 * 80 * 1.19 = 666.40 > 500
  await add(buyer, null, 100, 7);
  const placed = await buyer.request<{ checkout: { order: { id: number; status: string }; payment: null } }>(
    'mutation($a: CheckoutAccountInput!) { checkout(account: $a, expectedTotal: "666.40", idempotencyKey: "b2b-00001") { payment { gateway } order { id status } } }',
    { a: ACCOUNT },
  );
  assert.equal(placed.checkout.order.status, 'AWAITING_APPROVAL');
  const id = placed.checkout.order.id;
  const APPROVE = 'mutation($id: Int!) { orderApprove(id: $id) { status approvedBy } }';
  await assert.rejects(buyer.request(APPROVE, { id }), (e) => reasonOf(e) === 'NOT_APPROVER');
  await assert.rejects(clientOf(mock, { key: 'token-20' }).request(APPROVE, { id }), (e) => reasonOf(e) === 'NOT_FOUND');
  // the approver reads the company's order, account data included
  const seen = await approver.request<{ order: { account: { email: string } } }>('query($id: Int!) { order(id: $id) { account { email } } }', { id });
  assert.equal(seen.order.account.email, 'ada@example.com');
  const approved = await approver.request<{ orderApprove: { status: string; approvedBy: number } }>(APPROVE, { id });
  assert.deepEqual(approved.orderApprove, { status: 'PENDING', approvedBy: 31 });
  await assert.rejects(approver.request(APPROVE, { id }), (e) => reasonOf(e) === 'ORDER_STATUS');
  // quotes
  await add(buyer, null, 101, 10);
  const quote = await buyer.request<{ quoteRequest: { id: number; status: string } }>('mutation { quoteRequest(note: "Ten books") { id status } }');
  assert.equal(quote.quoteRequest.status, 'REQUESTED');
  await assert.rejects(buyer.request('mutation($id: Int!) { quoteAccept(id: $id) { id } }', { id: quote.quoteRequest.id }), (e) => reasonOf(e) === 'QUOTE_STATUS');
  mock.offerQuote(quote.quoteRequest.id, { 101: '15.00' });
  const basket = await buyer.request<{ quoteAccept: { quoteId: number; items: { price: { source: string } }[]; totalNet: { amount: string } } }>('mutation($id: Int!) { quoteAccept(id: $id) { quoteId items { price { source } } totalNet { amount } } }', { id: quote.quoteRequest.id });
  assert.equal(basket.quoteAccept.quoteId, quote.quoteRequest.id);
  assert.equal(basket.quoteAccept.items[0]?.price.source, 'QUOTE');
  assert.equal(basket.quoteAccept.totalNet.amount, '150.00');
  // other users see no quotes of the company; an anonymous caller has none
  assert.deepEqual((await clientOf(mock, { key: 'token-20' }).request<{ quotes: unknown[] }>('{ quotes { id } }')).quotes, []);
  // an expired offer
  await add(buyer, null, 102, 1);
  const q2 = await buyer.request<{ quoteRequest: { id: number } }>('mutation { quoteRequest { id } }');
  mock.offerQuote(q2.quoteRequest.id, { 101: '15.00', 102: '4.00' }, '2020-01-01T00:00:00Z');
  await assert.rejects(buyer.request('mutation($id: Int!) { quoteAccept(id: $id) { id } }', { id: q2.quoteRequest.id }), (e) => reasonOf(e) === 'QUOTE_EXPIRED');
});

test('shop: anonymous basket creation is rate limited per caller', async () => {
  const mock = shopMock({ shop: { ...SHOP, basketsPerMinute: 2 } });
  const anon = clientOf(mock);
  await create(anon);
  await create(anon);
  await assert.rejects(create(anon), (e) => reasonOf(e) === 'RATE_LIMITED');
});

test('shop: only a gone basket says BASKET_NOT_FOUND; a missing item or content is a plain NOT_FOUND', async () => {
  const mock = shopMock();
  const anon = clientOf(mock);
  const extensionsOf = (e: unknown) => (e as ExponentialGraphQLError).errors[0]?.extensions ?? {};
  const gone = await add(anon, 'x'.repeat(43), 100).catch((e: unknown) => e);
  assert.deepEqual([extensionsOf(gone)['code'], extensionsOf(gone)['reason']], ['NOT_FOUND', 'BASKET_NOT_FOUND']);
  const { token } = await create(anon);
  const item = await anon.request('mutation($t: String) { basketRemoveItem(token: $t, itemId: 99) { id } }', { t: token }).catch((e: unknown) => e);
  assert.deepEqual([extensionsOf(item)['code'], extensionsOf(item)['reason']], ['NOT_FOUND', undefined]);
  const content = await add(anon, token, 104).catch((e: unknown) => e);
  assert.deepEqual([extensionsOf(content)['code'], extensionsOf(content)['reason']], ['NOT_FOUND', undefined]);
  // an option field is chosen once
  await assert.rejects(add(anon, token, 100, 1, [{ attribute: 'size', optionId: 2 }, { attribute: 'size', optionId: 2 }]), (e) => reasonOf(e) === 'DUPLICATE_OPTION');
});

test('shop: approval fails closed in a currency without a limit', async () => {
  const mock = shopMock({ shop: { ...SHOP, products: { ...SHOP.products, 102: { price: '5.00', vatPercent: 7, prices: { USD: '6.00' } } } } });
  const buyer = clientOf(mock, { key: 'token-30' });
  await add(buyer, null, 102, 1);
  // a small order in EUR is under the limit
  const small = await buyer.request<{ checkout: { order: { status: string } } }>('mutation($a: CheckoutAccountInput!) { checkout(account: $a, expectedTotal: "5.35", idempotencyKey: "fc-000001") { order { status } } }', { a: ACCOUNT });
  assert.equal(small.checkout.order.status, 'PENDING');
  // the same order in USD: the company has no USD limit, so it waits for approval
  await add(buyer, null, 102, 1);
  const usd = await buyer.request<{ basketSetCurrency: { totalGross: { amount: string } } }>('mutation { basketSetCurrency(currency: "USD") { totalGross { amount } } }');
  const placed = await buyer.request<{ checkout: { order: { status: string } } }>('mutation($a: CheckoutAccountInput!, $e: String!) { checkout(account: $a, expectedTotal: $e, idempotencyKey: "fc-000002") { order { status } } }', { a: ACCOUNT, e: usd.basketSetCurrency.totalGross.amount });
  assert.equal(placed.checkout.order.status, 'AWAITING_APPROVAL');
});

test('shop: quote lines keep their quantities, a quote is accepted once and expires until checkout', async () => {
  let now = new Date('2026-12-01T00:00:00Z');
  const mock = shopMock({ now: () => now });
  const buyer = clientOf(mock, { key: 'token-30' });
  await add(buyer, null, 101, 4);
  const q = await buyer.request<{ quoteRequest: { id: number } }>('mutation { quoteRequest { id } }');
  mock.offerQuote(q.quoteRequest.id, { 101: '15.00' }, '2026-12-10T00:00:00Z');
  const ACCEPT = 'mutation($id: Int!) { quoteAccept(id: $id) { items { id quantity } totalGross { amount } } }';
  const basket = await buyer.request<{ quoteAccept: { items: { id: number }[]; totalGross: { amount: string } } }>(ACCEPT, { id: q.quoteRequest.id });
  await assert.rejects(buyer.request(ACCEPT, { id: q.quoteRequest.id }), (e) => reasonOf(e) === 'QUOTE_STATUS');
  const itemId = basket.quoteAccept.items[0]?.id ?? 0;
  await assert.rejects(buyer.request('mutation($i: Int!) { basketUpdateItem(itemId: $i, quantity: 5) { id } }', { i: itemId }), (e) => reasonOf(e) === 'QUOTE_LINE');
  // the offer ends before the order is placed
  now = new Date('2026-12-11T00:00:00Z');
  await assert.rejects(
    buyer.request('mutation($a: CheckoutAccountInput!, $e: String!) { checkout(account: $a, expectedTotal: $e, idempotencyKey: "q-0000001") { order { id } } }', { a: ACCOUNT, e: basket.quoteAccept.totalGross.amount }),
    (e) => reasonOf(e) === 'QUOTE_EXPIRED',
  );
  assert.equal((await buyer.request<{ quotes: { status: string }[] }>('{ quotes { status } }')).quotes[0]?.status, 'EXPIRED');
});

test('shop: a replayed checkout answers the original payment step', async () => {
  const mock = shopMock({ shop: { ...SHOP, payment: { gateway: 'stripe', clientSecret: 'pi_secret_1' } } });
  const ada = clientOf(mock, { key: 'token-20' });
  await add(ada, null, 102, 1);
  const CHECKOUT = 'mutation($a: CheckoutAccountInput!) { checkout(account: $a, expectedTotal: "5.35", idempotencyKey: "replay-001") { payment { gateway clientSecret } order { id } } }';
  const first = await ada.request<{ checkout: { payment: unknown; order: { id: number } } }>(CHECKOUT, { a: ACCOUNT });
  const again = await ada.request<{ checkout: { payment: unknown; order: { id: number } } }>(CHECKOUT, { a: ACCOUNT });
  assert.deepEqual(again.checkout, first.checkout);
  assert.deepEqual(first.checkout.payment, { gateway: 'stripe', clientSecret: 'pi_secret_1' });
});

test('shop: a key with shop:proxy forwards the visitor address for the basket limit; others cannot', async () => {
  const mock = shopMock({ shop: { ...SHOP, basketsPerMinute: 1 }, keys: [{ key: 'expk_bff', userId: 10, scopes: ['graphql:read', 'graphql:write', 'shop:proxy'] }] });
  const send = (key: string | undefined, address: string) =>
    post(mock, { query: 'mutation { basketCreate { token } }' }, { 'x-forwarded-for': address, ...(key ? { authorization: `Bearer ${key}` } : {}) });
  const codeOf = (r: { json: Record<string, unknown> }) => (r.json['errors'] as { extensions: { code: string } }[] | undefined)?.[0]?.extensions.code;
  assert.equal(codeOf(await send('expk_bff', '198.51.100.1')), undefined);
  assert.equal(codeOf(await send('expk_bff', '198.51.100.2')), undefined);
  assert.equal(codeOf(await send('expk_bff', '198.51.100.1')), 'RATE_LIMITED');
  // without the scope the header is ignored: every caller is the socket
  assert.equal(codeOf(await send(undefined, '203.0.113.1')), undefined);
  assert.equal(codeOf(await send(undefined, '203.0.113.2')), 'RATE_LIMITED');
});
