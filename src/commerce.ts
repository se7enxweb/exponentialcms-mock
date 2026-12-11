/**
 * The feature set `commerce` of the API contract (Exponential 6.0.15 or later, operations of @exponentialcms/api),
 * below /api/content/v1/commerce:
 *
 *   GET    /products                commerce.products         (commerceProducts)        public
 *   GET    /products/{nodeId}       commerce.product          (commerceProduct)         public
 *   GET    /orders                  commerce.orders           (commerceOrders)          signed-in users
 *   GET    /orders/{orderId}        commerce.order            (commerceOrder)           signed-in users
 *   POST   /basket                  commerce.basket.create    (commerceBasketCreate)    shop/buy
 *   GET    /basket                  commerce.basket.get       (commerceBasketGet)       shop/buy
 *   POST   /basket/lines            commerce.basket.add       (commerceBasketAdd)       shop/buy
 *   PATCH  /basket/lines/{lineId}   commerce.basket.update    (commerceBasketUpdate)    shop/buy
 *   DELETE /basket/lines/{lineId}   commerce.basket.remove    (commerceBasketRemove)    shop/buy
 *   POST   /checkout                commerce.checkout.start   (commerceCheckoutStart)   shop/buy
 *   POST   /checkout/confirm        commerce.checkout.confirm (commerceCheckoutConfirm) shop/buy
 *   POST   /checkout/cancel         commerce.checkout.cancel  (commerceCheckoutCancel)  shop/buy
 *   GET    /wishlist                commerce.wishlist.get     (commerceWishlistGet)     signed-in users
 *   POST   /wishlist/items          commerce.wishlist.add     (commerceWishlistAdd)     signed-in users
 *   DELETE /wishlist/items/{itemId} commerce.wishlist.remove  (commerceWishlistRemove)  signed-in users
 *
 * Switched on by the server option `commerce` (the kernel: `[ApiOperationSettings] EnabledSetList[]=commerce`). It
 * follows the kernel's code (expApiCommerceOperations, expApiBasket, expCommerceExport) and its order of checks: the
 * policy (401 `unauthorized` for the anonymous user, 403 `forbidden`), the scope of an API key (403
 * `insufficient_scope`: `read` for reads, `edit` for changes), the input against the operation's schema (422 `invalid`
 * with `errors[]`), then the operation. The answers are the contract's: amounts are numbers rounded to 4 digits, as
 * expCommerceExport::num() writes them.
 *
 * Baskets (expApiBasket): an anonymous client gets a signed token `<32 hex id>.<32 hex HMAC>` from
 * commerce.basket.create and sends it back in `X-Exponential-Basket`. A forged token is 401 `basket_token_invalid`, a
 * basket call without one 401 `basket_token_required`, the token of a basket that expired or was checked out 404
 * `basket_gone`. A signed-in user has one basket; a signed-in request that also sends a token moves the token's
 * lines into the user's basket and removes the token's basket. While a checkout runs, changes answer 409
 * `checkout_running`. Checkout: start (`review`, the temporary order with the account), confirm (`placed`, or
 * `payment` with the gateway's https `redirectUrl`; the order stays temporary until the gateway's callback, see
 * mock.completeCommercePayment), cancel. An empty basket is 409 `basket_empty`, no running checkout 409
 * `no_checkout`, an anonymous checkout without guest checkout 401 `sign_in_required`.
 *
 * The catalogue: `products` by content id (the shape of the option `shop`, whose values are used when the option
 * `commerce` names none): an ezprice amount in the shop's currency, VAT included or not, a fixed VAT percentage or the
 * VAT rule of the country `*` (the contract has no buyer country), options (ezoption) and the discount percent per
 * user (the kernel's discount rules). Companies, price lists and quotes of the option `shop` are not part of the
 * contract (Exponential has no B2B operations) and do nothing here.
 */

import { createHmac, randomBytes } from 'node:crypto';
import { canRead, classOf, type MockContext } from './context.js';
import type { MockProduct } from './shop.js';
import type { MockKey, MockNode, MockObject } from './types.js';

/**
 * The settings of the feature set commerce.
 *
 * @example
 * ```ts
 * import { createMockServer, mockSite, type MockCommerceOptions } from '@exponentialcms/mock';
 *
 * const commerce: MockCommerceOptions = {
 *   products: { 51: { price: '100.00' } },
 *   shipping: { cost: '4.90', vatPercent: 19 },
 *   payment: { redirectUrl: 'https://pay.example.test/session' },
 *   guestCheckout: true,
 * };
 * const mock = createMockServer({ site: mockSite().folder({ name: 'Shop' }, (shop) => shop.article({ title: 'Mug' })), commerce });
 * ```
 */
export interface MockCommerceOptions {
  /** Products by content id (default: the products of the option `shop`). */
  products?: Record<number, MockProduct>;
  /** The currency of the ezprice amounts (default: the option `shop`'s, else EUR). */
  currency?: string;
  /** VAT rules; the contract uses the rule of the country `*` (default: the option `shop`'s, else 19 % everywhere). */
  vatRules?: { country: string; categories?: number[]; vatPercent: number }[];
  /** Discount percent per user id (default: the option `shop`'s). */
  discounts?: Record<number, number>;
  /** The currency table's rates for `currency=`: currency => units per 1 of the shop's currency (missing: null amounts). */
  rates?: Record<string, number>;
  /** The shipping handler's cost (net, decimal) and its VAT percentage; default none. */
  shipping?: { cost: string; vatPercent: number } | null;
  /**
   * The payment gateway of the checkout (default: the option `shop`'s payment): confirm answers `payment` with its
   * address (`?order=<id>` added) when it is https, `payment` without an address when it is not, `placed` without one.
   */
  payment?: { redirectUrl?: string | null } | null;
  /** shop.ini [ShopSettings] AllowGuestCheckout (default: the option `shop`'s anonymousCheckout, else true). */
  guestCheckout?: boolean;
  /** The anonymous role grants shop/buy (default true). */
  anonymousBuy?: boolean;
  /** Users who may not buy (no shop/buy): 403 `forbidden`. */
  noBuy?: number[];
  /** site.ini [Session] SessionTimeout in seconds: an unused basket expires after it (default 3600). */
  sessionTimeout?: number;
}

/**
 * An order the set stored, as a test reads it back (mock.commerceOrders()).
 *
 * @example
 * ```ts
 * import type { MockCommerceOrder } from '@exponentialcms/mock';
 *
 * const orders: MockCommerceOrder[] = mock.commerceOrders();
 * const waiting = orders.find((o) => o.temporary);
 * if (waiting) mock.completeCommercePayment(waiting.id); // the payment gateway's callback
 * ```
 */
export interface MockCommerceOrder {
  id: number;
  orderNr: number;
  userId: number;
  /** Still temporary: a running checkout, or a payment the gateway has not confirmed. */
  temporary: boolean;
  status: string;
  currency: string;
  totalIncVat: number;
  totalExVat: number;
  account: Record<string, string> | null;
  lines: { objectId: number; name: string; count: number; unitIncVat: number; unitExVat: number }[];
}

interface Line {
  id: number;
  objectId: number;
  name: string;
  count: number;
  /** The price as stored when added (with the options' additional prices), VAT included or not. */
  price: number;
  vatIncluded: boolean;
  vatPercent: number;
  discount: number;
  options: { attributeId: number; choiceId: number; name: string; value: string; additional: number }[];
}

interface Basket {
  key: string;
  userId: number;
  lines: Line[];
  currency: string;
  orderId: number | null;
  expires: number;
}

interface Order {
  id: number;
  orderNr: number;
  userId: number;
  temporary: boolean;
  statusId: number;
  created: string;
  modified: string;
  archived: boolean;
  currency: string;
  lines: Line[];
  shipping: { incVat: number; exVat: number; vatPercent: number } | null;
  account: Record<string, string> | null;
  history: { statusId: number; modified: string }[];
}

interface Wish {
  id: number;
  objectId: number;
  name: string;
  /** how many the list keeps of it (ezwishlist item_count): 1 when added, as the kernel stores it */
  count: number;
  options: Line['options'];
}

interface State {
  key: string;
  baskets: Map<string, Basket>;
  orders: Order[];
  wishlists: Map<number, Wish[]>;
  nextLine: number;
  nextOrder: number;
}

const STATUS_NAMES: Record<number, string> = { 1: 'Pending', 2: 'Processing', 3: 'Delivered', 4: 'Awaiting payment', 5: 'Paid' };

/** An answer of the set: a status, a JSON body and headers. */
export interface CommerceAnswer {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

const PREFIX = '/api/content/v1/commerce';
const HEADER = 'x-exponential-basket';

/** Whether a path is one of the set. */
export function handlesCommerce(path: string): boolean {
  return path === PREFIX || path.startsWith(`${PREFIX}/`);
}

function problem(status: number, code: string, detail: string, extra: Record<string, unknown> = {}): CommerceAnswer {
  const title = code.charAt(0).toUpperCase() + code.slice(1).replace(/_/g, ' ');
  return { status, body: { type: `urn:exponential:problem:${code}`, title, status, detail, code, ...extra }, headers: { 'Content-Type': 'application/problem+json' } };
}

class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail);
  }
}

function ok(body: unknown, privateAnswer: boolean, tags: string[] = []): CommerceAnswer {
  return {
    status: 200,
    body,
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      ...(privateAnswer ? { 'Cache-Control': 'private, no-store' } : {}),
      ...(tags.length && !privateAnswer ? { 'X-Exponential-Cache-Tags': tags.join(' ') } : {}),
    },
  };
}

/** expCommerceExport::num(): a number rounded to 4 digits. */
function num(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

const states = new WeakMap<object, State>();

function stateOf(ctx: MockContext): State {
  let state = states.get(ctx.store);
  if (!state) {
    state = { key: randomBytes(32).toString('hex'), baskets: new Map(), orders: [], wishlists: new Map(), nextLine: 1, nextOrder: 1001 };
    states.set(ctx.store, state);
  }
  return state;
}

/**
 * The settings in use: the option `commerce`, with the option `shop`'s catalogue where it names none.
 *
 * @example
 * ```ts
 * import type { MockCommerceSettings } from '@exponentialcms/mock';
 *
 * const settings: MockCommerceSettings | undefined = mock.commerce;
 * settings?.noBuy.push(15); // user 15 may no longer buy: 403 forbidden
 * if (settings) settings.guestCheckout = false; // an anonymous checkout: 401 sign_in_required
 * ```
 */
export interface MockCommerceSettings {
  products: Record<number, MockProduct>;
  currency: string;
  vatRules: { country: string; categories?: number[]; vatPercent: number }[];
  discounts: Record<number, number>;
  rates: Record<string, number>;
  shipping: { cost: string; vatPercent: number } | null;
  payment: { redirectUrl?: string | null } | null;
  guestCheckout: boolean;
  anonymousBuy: boolean;
  noBuy: number[];
  sessionTimeout: number;
}

export function commerceSettings(options: MockCommerceOptions, shop: { products?: Record<number, MockProduct>; currency?: string; vatRules?: MockCommerceSettings['vatRules']; discounts?: Record<number, number>; payment?: { redirectUrl?: string } | null; anonymousCheckout?: boolean } = {}): MockCommerceSettings {
  return {
    products: options.products ?? shop.products ?? {},
    currency: options.currency ?? shop.currency ?? 'EUR',
    vatRules: options.vatRules ?? shop.vatRules ?? [{ country: '*', vatPercent: 19 }],
    discounts: options.discounts ?? shop.discounts ?? {},
    rates: options.rates ?? {},
    shipping: options.shipping ?? null,
    payment: options.payment !== undefined ? options.payment : (shop.payment ?? null),
    guestCheckout: options.guestCheckout ?? shop.anonymousCheckout ?? true,
    anonymousBuy: options.anonymousBuy ?? true,
    noBuy: options.noBuy ?? [],
    sessionTimeout: options.sessionTimeout ?? 3600,
  };
}

// ------------------------------------------------------------------ the contract's input check

type Schema = { type: 'integer' | 'string' | 'object'; minimum?: number; maximum?: number; maxLength?: number; minLength?: number; pattern?: RegExp; enum?: string[] };

/** expJsonSchemaValidator in short: the members of an object input, no others, each of its type and range. */
function validate(input: Record<string, unknown>, properties: Record<string, Schema>, required: string[] = []): string[] {
  const errors: string[] = [];
  for (const name of required) if (input[name] === undefined) errors.push(`/: missing ${name}`);
  for (const [name, value] of Object.entries(input)) {
    const schema = properties[name];
    const path = `/${name}`;
    if (!schema) {
      errors.push(`${path}: not allowed here`);
      continue;
    }
    const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value === 'number' ? (Number.isInteger(value) ? 'integer' : 'number') : typeof value === 'object' ? 'object' : typeof value;
    if (type !== schema.type) {
      errors.push(`${path}: expected ${schema.type}, got ${type}`);
      continue;
    }
    if (typeof value === 'number') {
      if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: less than ${schema.minimum}`);
      if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: greater than ${schema.maximum}`);
    }
    if (typeof value === 'string') {
      if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: shorter than ${schema.minLength}`);
      if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: longer than ${schema.maxLength}`);
      if (schema.pattern && !schema.pattern.test(value)) errors.push(`${path}: does not match ${schema.pattern.source}`);
      if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
    }
  }
  return errors;
}

/** A query or path value as the catalogue coerces it (coerceScalar): an integer string becomes an integer. */
function coerce(value: string, schema: Schema | undefined): unknown {
  if (schema?.type === 'integer' && /^-?\d{1,18}$/.test(value)) return Number(value);
  return value;
}

const ID: Schema = { type: 'integer', minimum: 1 };
const CURRENCY: Schema = { type: 'string', pattern: /^[A-Za-z]{3}$/ };
const OPTIONS: Schema = { type: 'object' };
const PAGING: Record<string, Schema> = { limit: { type: 'integer', minimum: 1, maximum: 100 }, offset: { type: 'integer', minimum: 0 } };
const text = (max: number): Schema => ({ type: 'string', maxLength: max });

interface Operation {
  method: string;
  path: RegExp;
  /** The path parameters, in order. */
  params: string[];
  /** public: everybody; user: signed-in users; buy: the policy shop/buy. */
  policy: 'public' | 'user' | 'buy';
  scope: 'read' | 'edit';
  input: Record<string, Schema>;
  required?: string[];
  run: (call: Call) => CommerceAnswer;
}

interface Call {
  ctx: MockContext;
  settings: MockCommerceSettings;
  input: Record<string, unknown>;
  token: string | null;
}

// ------------------------------------------------------------------ products and prices

function nameOf(ctx: MockContext, object: MockObject): string {
  const version = object.versions.find((v) => v.version === object.currentVersion);
  return version?.translations[object.mainLanguage]?.name ?? Object.values(version?.translations ?? {})[0]?.name ?? '';
}

function fieldsOf(ctx: MockContext, object: MockObject): Record<string, string> {
  const version = object.versions.find((v) => v.version === object.currentVersion);
  const fields = version?.translations[object.mainLanguage]?.fields ?? Object.values(version?.translations ?? {})[0]?.fields ?? {};
  const out: Record<string, string> = {};
  for (const [identifier, value] of Object.entries(fields)) {
    if (typeof value === 'string') out[identifier] = value.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    else if (typeof value === 'number' || typeof value === 'boolean') out[identifier] = String(value);
  }
  return out;
}

function vatOf(settings: MockCommerceSettings, product: MockProduct): { percent: number; known: boolean } {
  if (product.vatPercent !== undefined) return { percent: product.vatPercent, known: true };
  let best = 0;
  let percent = 0;
  for (const rule of settings.vatRules) {
    if (rule.country !== '*') continue;
    const cats = rule.categories ?? [];
    const k = cats.length === 0 ? 1 : product.category !== undefined && cats.includes(product.category) ? 2 : 0;
    if (k > best) {
      best = k;
      percent = rule.vatPercent;
    }
  }
  return { percent, known: best > 0 };
}

/** The entered price of a product in the shop's currency (ezprice, else the ezmultiprice amount of that currency). */
function enteredPrice(settings: MockCommerceSettings, product: MockProduct): number | null {
  const text = product.price ?? product.prices?.[settings.currency];
  return text === undefined ? null : Number(text);
}

function discountOf(ctx: MockContext, settings: MockCommerceSettings): number {
  return ctx.user.anonymous ? 0 : (settings.discounts[ctx.user.id] ?? 0);
}

/** expCommerceExport::price() in the contract's names (CommercePrice), null without a price. */
function priceAnswer(ctx: MockContext, settings: MockCommerceSettings, product: MockProduct, currency: string | false) {
  const price = enteredPrice(settings, product);
  if (price === null) return null;
  const vat = vatOf(settings, product).percent;
  const included = product.vatIncluded ?? false;
  const inc = included ? price : (price * (100 + vat)) / 100;
  const ex = included ? (price / (100 + vat)) * 100 : price;
  const discount = discountOf(ctx, settings);
  const discountInc = (inc * (100 - discount)) / 100;
  const discountEx = (ex * (100 - discount)) / 100;
  let inCurrency = null;
  if (currency && currency !== settings.currency) {
    const rate = settings.rates[currency];
    inCurrency = { currency, incVat: rate === undefined ? null : num(inc * rate), exVat: rate === undefined ? null : num(ex * rate) };
  }
  return {
    currency: settings.currency,
    price: num(price),
    incVat: num(inc),
    exVat: num(ex),
    vatPercent: num(vat),
    vatIncluded: included,
    discountPercent: num(discount),
    discountIncVat: num(discountInc),
    discountExVat: num(discountEx),
    hasDiscount: discount > 0,
    inCurrency,
  };
}

/** The option attributes of a product: one per option field identifier, ids from the object id (object * 1000 + n). */
function optionAttributes(objectId: number, product: MockProduct): { attributeId: number; identifier: string; choices: { id: number; value: string; additional: number }[] }[] {
  const out: { attributeId: number; identifier: string; choices: { id: number; value: string; additional: number }[] }[] = [];
  for (const option of product.options ?? []) {
    let attribute = out.find((a) => a.identifier === option.attribute);
    if (!attribute) {
      attribute = { attributeId: objectId * 1000 + out.length + 1, identifier: option.attribute, choices: [] };
      out.push(attribute);
    }
    attribute.choices.push({ id: option.id, value: option.value, additional: Number(option.additional) });
  }
  return out;
}

interface Found {
  node: MockNode;
  object: MockObject;
  product: MockProduct;
}

/** The product at a node the requester may read (404 otherwise). */
function productAt(ctx: MockContext, settings: MockCommerceSettings, nodeId: number): Found {
  const node = ctx.store.node(nodeId);
  const object = node ? ctx.store.object(node.objectId) : undefined;
  const product = object ? settings.products[object.id] : undefined;
  if (!node || !object || !product || !canRead(ctx, object, node)) throw new Problem(404, 'not_found', `There is no product at node ${nodeId}.`);
  return { node, object, product };
}

function productAnswer(ctx: MockContext, settings: MockCommerceSettings, found: Found, currency: string | false) {
  const { node, object, product } = found;
  return {
    nodeId: node.id,
    objectId: object.id,
    parentNodeId: node.parentId,
    name: nameOf(ctx, object),
    classIdentifier: classOf(ctx, object)?.identifier ?? object.classIdentifier,
    urlAlias: ctx.store.urlAlias(node.id, ctx.siteaccess.rootNodeId),
    published: object.published,
    price: priceAnswer(ctx, settings, product, currency),
    hasOptions: (product.options ?? []).length > 0,
  };
}

function currencyOf(input: Record<string, unknown>): string | false {
  return typeof input['currency'] === 'string' ? input['currency'].toUpperCase() : false;
}

function products(call: Call): CommerceAnswer {
  const { ctx, settings, input } = call;
  const limit = (input['limit'] as number | undefined) ?? 25;
  const offset = (input['offset'] as number | undefined) ?? 0;
  const parent = (input['parentNodeId'] as number | undefined) ?? 1;
  const parentNode = ctx.store.node(parent);
  const parentObject = parentNode && parent !== 1 ? ctx.store.object(parentNode.objectId) : undefined;
  if (!parentNode || (parent !== 1 && (!parentObject || !canRead(ctx, parentObject, parentNode)))) throw new Problem(404, 'not_found', `There is no node ${parent}.`);
  const all: Found[] = [];
  for (const node of ctx.store.descendants(parent, 100)) {
    const object = ctx.store.object(node.objectId);
    const product = object ? settings.products[object.id] : undefined;
    if (object && product && ctx.store.mainNode(object.id)?.id === node.id && canRead(ctx, object, node)) all.push({ node, object, product });
  }
  let hits: Found[];
  if (typeof input['q'] === 'string') {
    const needle = input['q'].trim().toLowerCase();
    hits = all
      .filter((f) => {
        const fields = fieldsOf(ctx, f.object);
        const hay = [nameOf(ctx, f.object), ...['product_number', 'short_description', 'description', 'caption'].map((k) => fields[k] ?? '')].join(' ').toLowerCase();
        return hay.includes(needle);
      })
      .sort((a, b) => nameOf(ctx, a.object).localeCompare(nameOf(ctx, b.object)));
  } else if (input['sort'] === 'published') {
    hits = [...all].sort((a, b) => (b.object.published ?? '').localeCompare(a.object.published ?? ''));
  } else {
    hits = [...all].sort((a, b) => nameOf(ctx, a.object).localeCompare(nameOf(ctx, b.object)));
  }
  const currency = currencyOf(input);
  return ok({ total: hits.length, offset, limit, items: hits.slice(offset, offset + limit).map((f) => productAnswer(ctx, settings, f, currency)) }, false, [`p${parent}`]);
}

function product(call: Call): CommerceAnswer {
  const { ctx, settings, input } = call;
  const found = productAt(ctx, settings, input['nodeId'] as number);
  const fields = fieldsOf(ctx, found.object);
  const options = optionAttributes(found.object.id, found.product).map((a) => ({
    attributeId: a.attributeId,
    identifier: a.identifier,
    type: 'ezoption',
    groups: [{ name: a.identifier, choices: a.choices.map((c) => ({ id: c.id, value: c.value, additionalPrice: num(c.additional) })) }],
  }));
  return ok(
    { ...productAnswer(ctx, settings, found, currencyOf(input)), number: fields['product_number'] ?? null, fields, options },
    false,
    [`c${found.object.id}`, `l${found.node.id}`],
  );
}

// ------------------------------------------------------------------ lines, baskets, orders

/** expCommerceExport::item() in the contract's names (CommerceLine). */
function lineAnswer(ctx: MockContext, line: Line) {
  const unitDiscounted = (line.price * (100 - line.discount)) / 100;
  const ex = line.vatIncluded ? (unitDiscounted / (100 + line.vatPercent)) * 100 : unitDiscounted;
  const inc = line.vatIncluded ? unitDiscounted : (unitDiscounted * (100 + line.vatPercent)) / 100;
  return {
    id: line.id,
    objectId: line.objectId,
    nodeId: ctx.store.mainNode(line.objectId)?.id ?? null,
    name: line.name,
    count: line.count,
    unitIncVat: num(inc),
    unitExVat: num(ex),
    vatPercent: num(line.vatPercent),
    discountPercent: num(line.discount),
    totalIncVat: num(inc * line.count),
    totalExVat: num(ex * line.count),
    options: line.options.map((o) => ({ name: o.name, value: o.value, additionalPrice: num(o.additional) })),
  };
}

function shippingOf(settings: MockCommerceSettings, lines: Line[]): { incVat: number; exVat: number; vatPercent: number } | null {
  if (!settings.shipping || lines.length === 0) return null;
  const ex = Number(settings.shipping.cost);
  if (!(ex > 0)) return null;
  return { exVat: ex, incVat: (ex * (100 + settings.shipping.vatPercent)) / 100, vatPercent: settings.shipping.vatPercent };
}

/** expApiCommerceOperations::basketAnswer(). */
function basketAnswer(ctx: MockContext, settings: MockCommerceSettings, basket: Basket | null, token: string | null = null) {
  const lines = basket ? basket.lines.map((l) => lineAnswer(ctx, l)) : [];
  const groups = new Map<number, { vatPercent: number; totalExVat: number; totalIncVat: number }>();
  for (const l of lines) {
    const g = groups.get(l.vatPercent) ?? { vatPercent: l.vatPercent, totalExVat: 0, totalIncVat: 0 };
    g.totalExVat += l.totalExVat;
    g.totalIncVat += l.totalIncVat;
    groups.set(l.vatPercent, g);
  }
  const vat = [...groups.values()].map((g) => ({ vatPercent: g.vatPercent, totalExVat: num(g.totalExVat), totalIncVat: num(g.totalIncVat), vat: num(g.totalIncVat - g.totalExVat) }));
  const sumInc = num(lines.reduce((s, l) => s + l.totalIncVat, 0));
  const sumEx = num(lines.reduce((s, l) => s + l.totalExVat, 0));
  const shipping = basket ? shippingOf(settings, basket.lines) : null;
  const inc = num(sumInc + (shipping ? num(shipping.incVat) : 0));
  const ex = num(sumEx + (shipping ? num(shipping.exVat) : 0));
  const order = basket?.orderId ? stateOf(ctx).orders.find((o) => o.id === basket.orderId) : undefined;
  let vatKnown = true;
  for (const line of basket?.lines ?? []) {
    const p = settings.products[line.objectId];
    if (p && !vatOf(settings, p).known) vatKnown = false;
  }
  return {
    token,
    currency: basket && basket.lines.length ? basket.currency : '',
    lines,
    vat,
    totals: {
      lines: lines.length,
      quantity: lines.reduce((s, l) => s + l.count, 0),
      totalIncVat: inc,
      totalExVat: ex,
      vat: num(inc - ex),
      shippingIncVat: shipping ? num(shipping.incVat) : null,
      shippingExVat: shipping ? num(shipping.exVat) : null,
    },
    vatKnown,
    checkoutOrderId: order && order.temporary ? order.id : null,
  };
}

function hmac(state: State, text: string): string {
  return createHmac('sha256', state.key).update(text).digest('hex').slice(0, 32);
}

function tokenId(state: State, token: string): string | null {
  const m = /^([0-9a-f]{32})\.([0-9a-f]{32})$/.exec(token);
  return m && m[1] && hmac(state, `token:${m[1]}`) === m[2] ? m[1] : null;
}

/** expApiBasket::fetch(): the basket of a session key that is not expired, attached to no order or a temporary one. */
function fetchBasket(ctx: MockContext, key: string): Basket | null {
  const state = stateOf(ctx);
  const basket = state.baskets.get(key);
  if (!basket) return null;
  if (basket.expires <= ctx.now.getTime()) {
    state.baskets.delete(key);
    return null;
  }
  if (basket.orderId) {
    const order = state.orders.find((o) => o.id === basket.orderId);
    if (order && !order.temporary) return null;
  }
  return basket;
}

function newBasket(ctx: MockContext, settings: MockCommerceSettings, key: string, userId: number): Basket {
  const basket: Basket = { key, userId, lines: [], currency: settings.currency, orderId: null, expires: 0 };
  stateOf(ctx).baskets.set(key, basket);
  return basket;
}

function touch(ctx: MockContext, settings: MockCommerceSettings, basket: Basket): void {
  basket.expires = ctx.now.getTime() + settings.sessionTimeout * 1000;
}

/** expApiBasket::forCall(): the request's basket, its token's lines merged into a signed-in user's. */
function forCall(call: Call, create: boolean): Basket | null {
  const { ctx, settings, token } = call;
  const state = stateOf(ctx);
  const id = token !== null ? tokenId(state, token) : null;
  if (token !== null && id === null) throw new Problem(401, 'basket_token_invalid', 'The basket token is not valid.');
  if (!ctx.user.anonymous && !ctx.key?.public) {
    const key = `user:${hmac(state, `user:${ctx.user.id}`)}`;
    let basket = fetchBasket(ctx, key);
    const tokenBasket = id !== null ? fetchBasket(ctx, `token:${hmac(state, `basket:${id}`)}`) : null;
    if (!basket && (create || tokenBasket)) basket = newBasket(ctx, settings, key, ctx.user.id);
    if (basket && tokenBasket && !tokenBasket.orderId) {
      for (const line of tokenBasket.lines) basket.lines.push(line);
      state.baskets.delete(tokenBasket.key);
    }
    if (basket) touch(ctx, settings, basket);
    return basket;
  }
  if (id === null) {
    if (create) throw new Problem(401, 'basket_token_required', 'An anonymous basket needs its token: commerce.basket.create, then the header X-Exponential-Basket.');
    return null;
  }
  const basket = fetchBasket(ctx, `token:${hmac(state, `basket:${id}`)}`);
  if (!basket) throw new Problem(404, 'basket_gone', 'The basket of this token is gone (expired or checked out): make a new one.');
  touch(ctx, settings, basket);
  return basket;
}

function requestBasket(call: Call): Basket {
  const basket = forCall(call, true);
  if (!basket) throw new Problem(404, 'basket_gone', 'There is no basket yet: commerce.basket.create.');
  return basket;
}

/** The option list of the input: attribute id => choice id, each checked against the product's options. */
function chosenOptions(found: Found, input: Record<string, unknown>): Line['options'] {
  const given = input['options'];
  if (given === undefined) return [];
  if (!given || typeof given !== 'object' || Array.isArray(given)) throw new Problem(422, 'invalid', 'An option is attribute id => choice id.');
  const attributes = optionAttributes(found.object.id, found.product);
  const out: Line['options'] = [];
  for (const [attribute, choice] of Object.entries(given as Record<string, unknown>)) {
    if (!/^\d+$/.test(attribute)) throw new Problem(422, 'invalid', 'An option is attribute id => choice id.');
    const a = attributes.find((x) => x.attributeId === Number(attribute));
    const c = a?.choices.find((x) => x.id === Number(choice));
    if (!a || !c || (typeof choice !== 'number' && typeof choice !== 'string')) throw new Problem(422, 'invalid', 'The options are not valid.');
    out.push({ attributeId: a.attributeId, choiceId: c.id, name: a.identifier, value: c.value, additional: c.additional });
  }
  return out;
}

/** The shop's addtobasket operation: the price as it is now, an identical line counted up. */
function add(call: Call, basket: Basket, found: Found, quantity: number, options: Line['options']): void {
  const { ctx, settings } = call;
  if (basket.orderId) throw new Problem(409, 'checkout_running', 'A checkout of this basket is running: confirm or cancel it first.');
  const entered = enteredPrice(settings, found.product);
  if (entered === null) throw new Problem(422, 'invalid', 'The object is not a product.');
  const same = basket.lines.find((l) => l.objectId === found.object.id && JSON.stringify(l.options.map((o) => [o.attributeId, o.choiceId])) === JSON.stringify(options.map((o) => [o.attributeId, o.choiceId])));
  if (same) {
    same.count += quantity;
    return;
  }
  basket.lines.push({
    id: stateOf(ctx).nextLine++,
    objectId: found.object.id,
    name: nameOf(ctx, found.object),
    count: quantity,
    price: entered + options.reduce((s, o) => s + o.additional, 0),
    vatIncluded: found.product.vatIncluded ?? false,
    vatPercent: vatOf(settings, found.product).percent,
    discount: discountOf(ctx, settings),
    options,
  });
}

function lineOf(basket: Basket, lineId: number): Line {
  const line = basket.lines.find((l) => l.id === lineId);
  if (!line) throw new Problem(404, 'not_found', `There is no line ${lineId} in this basket.`);
  if (basket.orderId) throw new Problem(409, 'checkout_running', 'A checkout of this basket is running: confirm or cancel it first.');
  return line;
}

function basketCreate(call: Call): CommerceAnswer {
  const { ctx, settings } = call;
  if (!ctx.user.anonymous && !ctx.key?.public) return ok(basketAnswer(ctx, settings, requestBasket(call)), true);
  const state = stateOf(ctx);
  const id = randomBytes(16).toString('hex');
  const token = `${id}.${hmac(state, `token:${id}`)}`;
  const basket = newBasket(ctx, settings, `token:${hmac(state, `basket:${id}`)}`, ctx.user.id);
  touch(ctx, settings, basket);
  return ok(basketAnswer(ctx, settings, basket, token), true);
}

function basketGet(call: Call): CommerceAnswer {
  return ok(basketAnswer(call.ctx, call.settings, forCall(call, false)), true);
}

function basketAdd(call: Call): CommerceAnswer {
  const basket = requestBasket(call);
  const found = productAt(call.ctx, call.settings, call.input['nodeId'] as number);
  add(call, basket, found, (call.input['quantity'] as number | undefined) ?? 1, chosenOptions(found, call.input));
  return ok(basketAnswer(call.ctx, call.settings, basket), true);
}

function basketUpdate(call: Call): CommerceAnswer {
  const basket = requestBasket(call);
  const line = lineOf(basket, call.input['lineId'] as number);
  const quantity = (call.input['quantity'] as number | undefined) ?? line.count;
  if (call.input['options'] !== undefined) {
    const node = call.ctx.store.mainNode(line.objectId);
    const object = call.ctx.store.object(line.objectId);
    const product = call.settings.products[line.objectId];
    if (!node || !object || !product || !canRead(call.ctx, object, node)) throw new Problem(409, 'conflict', 'The product of this line is gone.');
    const found = { node, object, product };
    const options = chosenOptions(found, call.input);
    basket.lines = basket.lines.filter((l) => l !== line);
    if (quantity > 0) add(call, basket, found, quantity, options);
  } else if (quantity === 0) {
    basket.lines = basket.lines.filter((l) => l !== line);
  } else {
    line.count = quantity;
  }
  return ok(basketAnswer(call.ctx, call.settings, basket), true);
}

function basketRemove(call: Call): CommerceAnswer {
  const basket = requestBasket(call);
  const line = lineOf(basket, call.input['lineId'] as number);
  basket.lines = basket.lines.filter((l) => l !== line);
  return ok(basketAnswer(call.ctx, call.settings, basket), true);
}

function orderTotals(ctx: MockContext, order: Order): { inc: number; ex: number } {
  const lines = order.lines.map((l) => lineAnswer(ctx, l));
  return {
    inc: num(lines.reduce((s, l) => s + l.totalIncVat, 0) + (order.shipping ? num(order.shipping.incVat) : 0)),
    ex: num(lines.reduce((s, l) => s + l.totalExVat, 0) + (order.shipping ? num(order.shipping.exVat) : 0)),
  };
}

function orderItems(order: Order) {
  return order.shipping ? [{ type: 'shipping', description: 'Shipping', priceIncVat: num(order.shipping.incVat), priceExVat: num(order.shipping.exVat), vatPercent: num(order.shipping.vatPercent) }] : [];
}

function checkoutAnswer(ctx: MockContext, status: string, order: Order, redirectUrl: string | null, message: string) {
  const totals = orderTotals(ctx, order);
  return {
    status,
    orderId: order.id,
    account: order.account,
    lines: order.lines.map((l) => lineAnswer(ctx, l)),
    orderItems: orderItems(order),
    totalIncVat: totals.inc,
    totalExVat: totals.ex,
    currency: order.currency,
    redirectUrl,
    message,
  };
}

function temporaryOrder(ctx: MockContext, basket: Basket): Order {
  const order = basket.orderId ? stateOf(ctx).orders.find((o) => o.id === basket.orderId) : undefined;
  if (!order || !order.temporary) throw new Problem(409, 'no_checkout', 'No checkout of this basket is running: commerce.checkout.start.');
  return order;
}

const ACCOUNT_FIELDS = ['firstName', 'lastName', 'email', 'street1', 'street2', 'zip', 'city', 'state', 'country', 'phone', 'comment'] as const;

function checkoutStart(call: Call): CommerceAnswer {
  const { ctx, settings, input } = call;
  const basket = requestBasket(call);
  if (basket.lines.length === 0) throw new Problem(409, 'basket_empty', 'The basket is empty.');
  if ((ctx.user.anonymous || ctx.key?.public) && !settings.guestCheckout) throw new Problem(401, 'sign_in_required', 'Sign in to check out (shop.ini [ShopSettings] AllowGuestCheckout is not true).');
  const state = stateOf(ctx);
  let order = basket.orderId ? state.orders.find((o) => o.id === basket.orderId && o.temporary) : undefined;
  const now = ctx.now.toISOString().replace(/\.\d{3}Z$/, '+00:00');
  if (!order) {
    const id = state.nextOrder++;
    order = { id, orderNr: 0, userId: ctx.user.id, temporary: true, statusId: 0, created: now, modified: now, archived: false, currency: basket.currency, lines: basket.lines, shipping: shippingOf(settings, basket.lines), account: null, history: [] };
    state.orders.push(order);
    basket.orderId = id;
  }
  order.lines = basket.lines;
  order.shipping = shippingOf(settings, basket.lines);
  const account: Record<string, string> = {};
  for (const field of ACCOUNT_FIELDS) account[field] = typeof input[field] === 'string' ? (input[field] as string).trim() : '';
  order.account = account;
  return ok(checkoutAnswer(ctx, 'review', order, null, 'Confirm with commerce.checkout.confirm; nothing is charged yet.'), true);
}

function place(ctx: MockContext, order: Order, statusId: number): void {
  const state = stateOf(ctx);
  const when = ctx.now.toISOString().replace(/\.\d{3}Z$/, '+00:00');
  order.temporary = false;
  order.orderNr = state.orders.filter((o) => o.orderNr > 0).length + 1;
  order.statusId = statusId;
  order.modified = when;
  order.history.unshift({ statusId, modified: when });
}

function checkoutConfirm(call: Call): CommerceAnswer {
  const { ctx, settings } = call;
  const basket = requestBasket(call);
  const order = temporaryOrder(ctx, basket);
  const payment = settings.payment;
  if (payment) {
    const address = payment.redirectUrl ? `${payment.redirectUrl}${payment.redirectUrl.includes('?') ? '&' : '?'}order=${order.id}` : null;
    const redirect = address && /^https:\/\//.test(address) ? address : null;
    return ok(
      checkoutAnswer(
        ctx,
        'payment',
        order,
        redirect,
        redirect !== null
          ? "The payment gateway takes over: send the buyer to redirectUrl; the order completes on the gateway's callback."
          : 'A workflow of the checkout waits (a payment gateway without an address for the API); the order completes when it finishes.',
      ),
      true,
    );
  }
  place(ctx, order, 1);
  return ok(checkoutAnswer(ctx, 'placed', order, null, 'The order is placed.'), true);
}

function checkoutCancel(call: Call): CommerceAnswer {
  const { ctx, settings } = call;
  const basket = requestBasket(call);
  const order = temporaryOrder(ctx, basket);
  const state = stateOf(ctx);
  state.orders = state.orders.filter((o) => o !== order);
  basket.orderId = null;
  return ok(basketAnswer(ctx, settings, basket), true);
}

function orderAnswer(ctx: MockContext, order: Order, detail: boolean) {
  const totals = orderTotals(ctx, order);
  const out: Record<string, unknown> = {
    id: order.id,
    orderNr: order.orderNr,
    created: order.created,
    status: STATUS_NAMES[order.statusId] ?? String(order.statusId),
    statusModified: order.modified,
    archived: order.archived,
    currency: order.currency,
    totalIncVat: totals.inc,
    totalExVat: totals.ex,
  };
  if (!detail) return out;
  return {
    ...out,
    lines: order.lines.map((l) => lineAnswer(ctx, l)),
    orderItems: orderItems(order),
    history: order.history.map((h) => ({ status: STATUS_NAMES[h.statusId] ?? String(h.statusId), modified: h.modified })),
  };
}

function orders(call: Call): CommerceAnswer {
  const { ctx, input } = call;
  const limit = (input['limit'] as number | undefined) ?? 25;
  const offset = (input['offset'] as number | undefined) ?? 0;
  const mine = stateOf(ctx)
    .orders.filter((o) => o.userId === ctx.user.id && !o.temporary)
    .sort((a, b) => b.id - a.id);
  return ok({ total: mine.length, offset, limit, items: mine.slice(offset, offset + limit).map((o) => orderAnswer(ctx, o, false)) }, true);
}

function order(call: Call): CommerceAnswer {
  const { ctx, input } = call;
  const found = stateOf(ctx).orders.find((o) => o.id === input['orderId']);
  if (!found || found.userId !== ctx.user.id || found.temporary) throw new Problem(404, 'not_found', `There is no order ${String(input['orderId'])} of this user.`);
  return ok(orderAnswer(ctx, found, true), true);
}

function wishlistAnswer(call: Call, items: Wish[]) {
  const { ctx, settings } = call;
  return {
    items: items.map((w) => {
      const object = ctx.store.object(w.objectId);
      const node = ctx.store.mainNode(w.objectId);
      const readable = object && node && canRead(ctx, object, node);
      const product = settings.products[w.objectId];
      return {
        id: w.id,
        objectId: w.objectId,
        nodeId: readable ? node.id : null,
        name: w.name,
        count: w.count,
        options: w.options.map((o) => ({ name: o.name, value: o.value, additionalPrice: 0 })),
        price: readable && product ? priceAnswer(ctx, settings, product, false) : null,
      };
    }),
  };
}

function wishlist(call: Call): Wish[] {
  const state = stateOf(call.ctx);
  let list = state.wishlists.get(call.ctx.user.id);
  if (!list) {
    list = [];
    state.wishlists.set(call.ctx.user.id, list);
  }
  return list;
}

function wishlistAdd(call: Call): CommerceAnswer {
  const found = productAt(call.ctx, call.settings, call.input['nodeId'] as number);
  const options = chosenOptions(found, call.input);
  const list = wishlist(call);
  if (!(options.length === 0 && list.some((w) => w.objectId === found.object.id && w.options.length === 0))) {
    list.push({ id: stateOf(call.ctx).nextLine++, objectId: found.object.id, name: nameOf(call.ctx, found.object), count: 1, options });
  }
  return ok(wishlistAnswer(call, list), true);
}

function wishlistRemove(call: Call): CommerceAnswer {
  const list = wishlist(call);
  const at = list.findIndex((w) => w.id === call.input['itemId']);
  if (at < 0) throw new Problem(404, 'not_found', `There is no item ${String(call.input['itemId'])} on this wish list.`);
  list.splice(at, 1);
  return ok(wishlistAnswer(call, list), true);
}

const OPERATIONS: Operation[] = [
  { method: 'GET', path: /^\/products$/, params: [], policy: 'public', scope: 'read', input: { parentNodeId: ID, q: { type: 'string', minLength: 1, maxLength: 200 }, sort: { type: 'string', enum: ['name', 'published'] }, currency: CURRENCY, ...PAGING }, run: products },
  { method: 'GET', path: /^\/products\/([^/]+)$/, params: ['nodeId'], policy: 'public', scope: 'read', input: { nodeId: ID, currency: CURRENCY }, required: ['nodeId'], run: product },
  { method: 'GET', path: /^\/orders$/, params: [], policy: 'user', scope: 'read', input: { ...PAGING }, run: orders },
  { method: 'GET', path: /^\/orders\/([^/]+)$/, params: ['orderId'], policy: 'user', scope: 'read', input: { orderId: ID }, required: ['orderId'], run: order },
  { method: 'POST', path: /^\/basket$/, params: [], policy: 'buy', scope: 'edit', input: {}, run: basketCreate },
  { method: 'GET', path: /^\/basket$/, params: [], policy: 'buy', scope: 'read', input: {}, run: basketGet },
  { method: 'POST', path: /^\/basket\/lines$/, params: [], policy: 'buy', scope: 'edit', input: { nodeId: ID, quantity: { type: 'integer', minimum: 1, maximum: 10000 }, options: OPTIONS }, required: ['nodeId'], run: basketAdd },
  { method: 'PATCH', path: /^\/basket\/lines\/([^/]+)$/, params: ['lineId'], policy: 'buy', scope: 'edit', input: { lineId: ID, quantity: { type: 'integer', minimum: 0, maximum: 10000 }, options: OPTIONS }, required: ['lineId'], run: basketUpdate },
  { method: 'DELETE', path: /^\/basket\/lines\/([^/]+)$/, params: ['lineId'], policy: 'buy', scope: 'edit', input: { lineId: ID }, required: ['lineId'], run: basketRemove },
  {
    method: 'POST',
    path: /^\/checkout$/,
    params: [],
    policy: 'buy',
    scope: 'edit',
    input: { firstName: text(100), lastName: text(100), email: text(150), street1: text(200), street2: text(200), zip: text(20), city: text(100), state: text(100), country: text(100), phone: text(50), comment: text(2000) },
    required: ['firstName', 'lastName', 'email'],
    run: checkoutStart,
  },
  { method: 'POST', path: /^\/checkout\/confirm$/, params: [], policy: 'buy', scope: 'edit', input: {}, run: checkoutConfirm },
  { method: 'POST', path: /^\/checkout\/cancel$/, params: [], policy: 'buy', scope: 'edit', input: {}, run: checkoutCancel },
  { method: 'GET', path: /^\/wishlist$/, params: [], policy: 'user', scope: 'read', input: {}, run: (call) => ok(wishlistAnswer(call, wishlist(call)), true) },
  { method: 'POST', path: /^\/wishlist\/items$/, params: [], policy: 'user', scope: 'edit', input: { nodeId: ID, options: OPTIONS }, required: ['nodeId'], run: wishlistAdd },
  { method: 'DELETE', path: /^\/wishlist\/items\/([^/]+)$/, params: ['itemId'], policy: 'user', scope: 'edit', input: { itemId: ID }, required: ['itemId'], run: wishlistRemove },
];

/**
 * The operations of the set, by their contract ids (for the documentation and the tests).
 *
 * @example
 * ```ts
 * import { COMMERCE_OPERATION_COUNT } from '@exponentialcms/mock';
 *
 * console.log(COMMERCE_OPERATION_COUNT); // 15
 * ```
 */
export const COMMERCE_OPERATION_COUNT = OPERATIONS.length;

/**
 * Answers a request of the set. `key` is the key or OAuth token the request was signed in with (undefined:
 * anonymous); `query` the query string; `body` the parsed JSON body (undefined without one).
 */
export function answerCommerce(
  ctx: MockContext,
  settings: MockCommerceSettings,
  request: { method: string; path: string; query: URLSearchParams; body: unknown; headers: Headers },
  key: MockKey | undefined,
): CommerceAnswer {
  const rest = request.path.slice(PREFIX.length) || '/';
  const method = request.method.toUpperCase();
  const candidates = OPERATIONS.filter((o) => o.path.test(rest));
  const operation = candidates.find((o) => o.method === method);
  if (!operation) {
    if (candidates.length) return { ...problem(405, 'bad_request', `Use ${candidates.map((o) => o.method).join(' or ')}.`), headers: { 'Content-Type': 'application/problem+json', Allow: candidates.map((o) => o.method).join(', ') } };
    return problem(404, 'not_found', `There is no operation at ${request.path}.`);
  }
  // the policy: public, signed-in users, or shop/buy
  const anonymous = ctx.user.anonymous || key?.public === true;
  if (operation.policy === 'user' && anonymous) return problem(401, 'unauthorized', 'Sign in to call this operation.');
  if (operation.policy === 'buy') {
    const buys = anonymous ? settings.anonymousBuy && !settings.noBuy.includes(ctx.user.id) : !settings.noBuy.includes(ctx.user.id);
    if (!buys) return anonymous ? problem(401, 'unauthorized', 'Sign in to call this operation.') : problem(403, 'forbidden', 'This user may not call this operation.');
  }
  // the scope of an API key: read for reads, edit for changes (an OAuth token is the user's)
  if (key && key.key.startsWith('expk_')) {
    const scopes = key.scopes ?? ['graphql:read'];
    const has = operation.scope === 'read' ? scopes.includes('read') || scopes.includes('graphql:read') || scopes.includes('edit') : scopes.includes('edit') && !key.public;
    if (!has) return problem(403, 'insufficient_scope', `The API key does not have the scope ${operation.scope} this operation needs.`);
  }
  // the input: path parameters, the query (GET) or the JSON body
  const input: Record<string, unknown> = {};
  if (method === 'GET') {
    for (const [name, value] of request.query) input[name] = coerce(value, operation.input[name]);
  } else if (request.body !== undefined) {
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)) return problem(422, 'invalid', 'The input is not valid: /: expected object', { errors: ['/: expected object'] });
    Object.assign(input, request.body);
  }
  const m = operation.path.exec(rest);
  operation.params.forEach((name, i) => {
    input[name] = coerce(decodeURIComponent(m?.[i + 1] ?? ''), operation.input[name]);
  });
  const errors = validate(input, operation.input, operation.required);
  if (errors.length) return problem(422, 'invalid', `The input is not valid: ${errors.slice(0, 5).join('; ')}`, { errors });
  const header = request.headers.get(HEADER);
  const token = header !== null && header.trim() !== '' ? header.trim() : null;
  try {
    return operation.run({ ctx, settings, input, token });
  } catch (error) {
    if (error instanceof Problem) return problem(error.status, error.code, error.message, error.extra);
    throw error;
  }
}

/** The orders of the set, oldest first, as copies (mock.commerceOrders()). */
export function commerceOrdersOf(ctx: MockContext): MockCommerceOrder[] {
  return stateOf(ctx).orders.map((o) => {
    const totals = orderTotals(ctx, o);
    return {
      id: o.id,
      orderNr: o.orderNr,
      userId: o.userId,
      temporary: o.temporary,
      status: o.temporary ? 'temporary' : (STATUS_NAMES[o.statusId] ?? String(o.statusId)),
      currency: o.currency,
      totalIncVat: totals.inc,
      totalExVat: totals.ex,
      account: o.account ? { ...o.account } : null,
      lines: o.lines.map((l) => {
        const a = lineAnswer(ctx, l);
        return { objectId: l.objectId, name: l.name, count: l.count, unitIncVat: a.unitIncVat, unitExVat: a.unitExVat };
      }),
    };
  });
}

/**
 * The payment gateway's callback: the temporary order of a `payment` checkout completes (status Paid), and its
 * basket is gone. False when there is no such temporary order.
 */
export function completeCommercePaymentIn(ctx: MockContext, orderId: number): boolean {
  const order = stateOf(ctx).orders.find((o) => o.id === orderId && o.temporary);
  if (!order) return false;
  place(ctx, order, 5);
  return true;
}
