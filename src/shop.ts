/**
 * The shop over the API: prices, the basket, checkout, orders, shipping and business customers, proposed kernel
 * pieces (not in Exponential's GraphQL schema; the kernel's shop on the API is the feature set commerce, see
 * commerce.ts; see @exponentialcms/commerce, docs/design.md). Switched on by the server option
 * `shop`, which adds the shop types to the schema. The rules proposed there, in short:
 *
 * - the server computes every price: no field takes one; amounts are exact (`Money` in minor units);
 * - an anonymous basket is reached only with its token (a 256-bit secret, kept hashed, answered once by
 *   basketCreate); a signed-in user's basket is bound to the user; a signed-in call with a token is BAD_USER_INPUT;
 * - VAT per country with the rule order of eZDefaultVATHandler, the user's discount percent, a company's price list;
 * - checkout re-prices and refuses a changed total (BAD_USER_INPUT, reason PRICE_CHANGED); one idempotency key
 *   places one order;
 * - orders, quotes and companies are scoped to the caller; anything else is NOT_FOUND; a gone basket is NOT_FOUND
 * with reason BASKET_NOT_FOUND (the only NOT_FOUND a client may replace its token on);
 * - an order of a company BUYER above the approval limit, or in a currency the company has no limit for (fails
 *   closed), waits for an APPROVER or ADMIN (never the buyer);
 * - a quote is accepted once, its lines keep their quantities, and it expires until the order is placed.
 */

import { createHash, randomBytes } from 'node:crypto';
import type { GraphQLFieldResolver } from 'graphql';
import { canRead, type MockContext } from './context.js';
import { MockApiError } from './errors.js';
import type { MockStore } from './store.js';

/**
 * A product: content of the site with a price (an ezprice and/or an ezmultiprice field, in the shop's terms).
 *
 * @example
 * ```ts
 * import type { MockProduct } from '@exponentialcms/mock';
 *
 * const shirt: MockProduct = { price: '100.00', vatIncluded: false, prices: { USD: '110.00' }, options: [{ attribute: 'size', id: 1, value: 'XL', additional: '5.00' }] };
 * ```
 */
export interface MockProduct {
  /** The name shown in the basket (default: the content's name). */
  name?: string;
  /** The ezprice amount, in the shop's default currency (decimal string). */
  price?: string;
  /** The stored price includes VAT (default false). */
  vatIncluded?: boolean;
  /** A fixed VAT percentage (a VAT type); undefined: dynamic, chosen by the VAT rules. */
  vatPercent?: number;
  /** The product category id (ezproductcategory), for the VAT rules. */
  category?: number;
  /** ezmultiprice: currency => decimal amount. */
  prices?: Record<string, string>;
  /** Options (ezoption): the option field identifier, the option id, its text and the amount it adds. */
  options?: { attribute: string; id: number; value: string; additional: string }[];
}

/**
 * A shipping method.
 *
 * @example
 * ```ts
 * import type { MockShippingMethod } from '@exponentialcms/mock';
 *
 * const dhl: MockShippingMethod = { id: 'dhl', name: 'DHL', cost: { EUR: '4.90' }, vatPercent: 19, freeFrom: { EUR: '50.00' } };
 * ```
 */
export interface MockShippingMethod {
  id: string;
  name: string;
  /** Countries it ships to (default: every country of the shop). */
  countries?: string[];
  /** Net cost per currency (decimal). */
  cost: Record<string, string>;
  vatPercent: number;
  /** Free from this subtotal (gross) per currency. */
  freeFrom?: Record<string, string>;
}

/**
 * The role of a member of a company account in the GraphQL shop proposal: a buyer, an approver of orders above the
 * limit, or an administrator.
 *
 * @example
 * ```ts
 * import type { MockCompanyRole } from '@exponentialcms/mock';
 *
 * const role: MockCompanyRole = 'APPROVER';
 * ```
 */
export type MockCompanyRole = 'BUYER' | 'APPROVER' | 'ADMIN';

/**
 * A company account (a user group with company data).
 *
 * @example
 * ```ts
 * import type { MockCompany } from '@exponentialcms/mock';
 *
 * const acme: MockCompany = { id: 1, name: 'ACME', members: [{ userId: 30, role: 'BUYER' }, { userId: 31, role: 'APPROVER' }], approvalLimit: { EUR: '1000.00' } };
 * ```
 */
export interface MockCompany {
  id: number;
  name: string;
  vatId?: string;
  members: { userId: number; role: MockCompanyRole }[];
  /** Orders of a BUYER above this gross total wait for approval: currency => decimal. */
  approvalLimit?: Record<string, string>;
  /** The price list of the company (a key of priceLists). */
  priceList?: string;
}

/**
 * The shop's settings.
 *
 * @example
 * ```ts
 * import { createMockServer, mockSite, type MockShopOptions } from '@exponentialcms/mock';
 *
 * const shop: MockShopOptions = {
 *   products: { 100: { price: '100.00' } },
 *   vatRules: [{ country: '*', vatPercent: 19 }, { country: 'AT', vatPercent: 20 }],
 *   shipping: [{ id: 'dhl', name: 'DHL', cost: { EUR: '4.90' }, vatPercent: 19 }],
 * };
 * const mock = createMockServer({ site: mockSite().article({ id: 100, title: 'Shirt' }), shop });
 * ```
 */
export interface MockShopOptions {
  /** Products by content id. */
  products?: Record<number, MockProduct>;
  /** The default currency (the ezprice currency, default EUR). */
  currency?: string;
  /** Active currencies (default: the default currency and every currency of a product). */
  currencies?: string[];
  /** Countries the shop sells to (default DE, AT, CH, FR, NL, GB, US). */
  countries?: string[];
  /** VAT rules (default: 19 % everywhere). */
  vatRules?: { country: string; categories?: number[]; vatPercent: number }[];
  shipping?: MockShippingMethod[];
  /** Discount percent per user id (the discount rules of the user and their groups). */
  discounts?: Record<number, number>;
  companies?: MockCompany[];
  /** Price lists: name => content id => currency => net decimal amount. */
  priceLists?: Record<string, Record<number, Record<string, string>>>;
  /** Orders without an account (default true). */
  anonymousCheckout?: boolean;
  /** The largest quantity of an item (default 999). */
  maxQuantity?: number;
  /** A redirect payment gateway: checkout answers its address with the order id. */
  payment?: { gateway: string; redirectUrl?: string; clientSecret?: string } | null;
  /** Users with shop/administrate (default [14], the administrator). */
  administrators?: number[];
  /** New anonymous baskets per caller address per minute (default 30). */
  basketsPerMinute?: number;
}

/**
 * A stored order, as a test reads it back.
 *
 * @example
 * ```ts
 * import type { MockOrder } from '@exponentialcms/mock';
 *
 * const orders: MockOrder[] = mock.shopOrders();
 * console.log(orders[0]?.status, orders[0]?.totalGross);
 * ```
 */
export interface MockOrder {
  id: number;
  orderNr: number;
  userId: number;
  companyId: number | null;
  status: string;
  statusId: number;
  created: string;
  currency: string;
  items: { contentId: number; name: string; quantity: number; vatPercent: number; discountPercent: number; unitNet: number; unitGross: number; lineNet: number; lineGross: number }[];
  shipping: { id: string; name: string; vatPercent: number; net: number; gross: number } | null;
  totalNet: number;
  totalGross: number;
  account: Record<string, string | null>;
  receiptToken: string;
  approvedBy: number | null;
}

interface Ratio {
  n: bigint;
  d: bigint;
}

interface BasketItem {
  id: number;
  contentId: number;
  quantity: number;
  options: { attribute: string; optionId: number }[];
  quotePrice?: Ratio;
}

interface MockBasket {
  id: string;
  userId: number | null;
  currency: string;
  country: string | null;
  items: BasketItem[];
  nextItem: number;
  shippingId: string | null;
  quoteId: number | null;
  seenPrices: Map<number, string>;
  touched: number;
}

interface MockQuote {
  id: number;
  companyId: number;
  userId: number;
  status: 'REQUESTED' | 'OFFERED' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED';
  created: string;
  validUntil: string | null;
  note: string | null;
  currency: string;
  items: { contentId: number; quantity: number; unit?: Ratio }[];
}

interface ShopState {
  baskets: Map<string, MockBasket>;
  tokens: Map<string, string>;
  userBaskets: Map<number, string>;
  orders: MockOrder[];
  idempotency: Map<string, number>;
  payments: Map<number, { gateway: string; redirectUrl: string | null; clientSecret: string | null }>;
  quotes: MockQuote[];
  creates: Map<string, number[]>;
}

const states = new WeakMap<MockStore, ShopState>();

function stateOf(store: MockStore): ShopState {
  let state = states.get(store);
  if (!state) {
    state = { baskets: new Map(), tokens: new Map(), userBaskets: new Map(), orders: [], idempotency: new Map(), payments: new Map(), quotes: [], creates: new Map() };
    states.set(store, state);
  }
  return state;
}

/**
 * The root fields of Mutation the shop opens to anonymous callers (anonymousMutationFields()).
 *
 * @example
 * ```ts
 * import { SHOP_ANONYMOUS_MUTATION_FIELDS } from '@exponentialcms/mock';
 *
 * console.log(SHOP_ANONYMOUS_MUTATION_FIELDS.has('basketCreate')); // true
 * ```
 */
export const SHOP_ANONYMOUS_MUTATION_FIELDS: ReadonlySet<string> = new Set([
  'basketCreate',
  'basketAddItem',
  'basketUpdateItem',
  'basketRemoveItem',
  'basketSetCountry',
  'basketSetCurrency',
  'basketSetShipping',
  'checkout',
]);

const STATUS_IDS: Record<string, number> = {
  PENDING: 1,
  PROCESSING: 2,
  AWAITING_PAYMENT: 4,
  PAID: 5,
  CANCELLED: 13,
  AWAITING_APPROVAL: 1001,
};

// arithmetic: exact ratios, rounded once half away from zero

function dec(text: string): Ratio {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new TypeError(`mock shop: not a decimal amount: ${text}`);
  const f = m[3] ?? '';
  return { n: BigInt((m[2] ?? '0') + f) * (m[1] === '-' ? -1n : 1n), d: 10n ** BigInt(f.length) };
}

function pct(percent: number): Ratio {
  return dec(Number(percent.toPrecision(12)).toString());
}

const mul = (a: Ratio, b: Ratio): Ratio => ({ n: a.n * b.n, d: a.d * b.d });
const add = (a: Ratio, b: Ratio): Ratio => ({ n: a.n * b.d + b.n * a.d, d: a.d * b.d });
const plusPct = (p: number): Ratio => {
  const r = pct(p);
  return { n: 100n * r.d + r.n, d: 100n * r.d };
};
const minusPct = (p: number): Ratio => {
  const r = pct(p);
  return { n: 100n * r.d - r.n, d: 100n * r.d };
};
const inv = (a: Ratio): Ratio => ({ n: a.d, d: a.n });

function roundMinor(value: Ratio, digits: number): number {
  const scaled = value.n * 10n ** BigInt(digits);
  const neg = scaled < 0n;
  const mag = neg ? -scaled : scaled;
  let q = mag / value.d;
  if ((mag % value.d) * 2n >= value.d) q += 1n;
  return Number(neg ? -q : q);
}

const digitCache = new Map<string, number>();
function digitsOf(currency: string): number {
  let d = digitCache.get(currency);
  if (d === undefined) {
    try {
      d = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
    } catch {
      d = 2;
    }
    digitCache.set(currency, d);
  }
  return d;
}

function moneyOut(minor: number, currency: string): { currency: string; minor: number; fractionDigits: number; amount: string } {
  const digits = digitsOf(currency);
  const neg = minor < 0;
  const text = Math.abs(minor).toString().padStart(digits + 1, '0');
  const amount = digits === 0 ? text : `${text.slice(0, -digits)}.${text.slice(-digits)}`;
  return { currency, minor, fractionDigits: digits, amount: neg ? `-${amount}` : amount };
}

function amountToMinor(text: string, currency: string): number | undefined {
  try {
    const r = dec(text);
    const digits = digitsOf(currency);
    const scaled = r.n * 10n ** BigInt(digits);
    return scaled % r.d === 0n ? Number(scaled / r.d) : undefined;
  } catch {
    return undefined;
  }
}

function bad(message: string, reason: string, extra: Record<string, unknown> = {}): MockApiError {
  return new MockApiError('BAD_USER_INPUT', message, { reason, ...extra });
}

const notFound = (what: string): MockApiError => new MockApiError('NOT_FOUND', `${what} not found.`);
/** The basket of a token or user is gone (unknown, expired, checked out, merged): the only NOT_FOUND a basket handler may replace a token on. */
const basketGone = (): MockApiError => new MockApiError('NOT_FOUND', 'Basket not found.', { reason: 'BASKET_NOT_FOUND' });

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

class Shop {
  readonly currency: string;
  readonly countries: string[];
  readonly max: number;
  constructor(readonly options: MockShopOptions) {
    this.currency = options.currency ?? 'EUR';
    this.countries = options.countries ?? ['DE', 'AT', 'CH', 'FR', 'NL', 'GB', 'US'];
    this.max = options.maxQuantity ?? 999;
  }

  currencies(): string[] {
    if (this.options.currencies) return this.options.currencies;
    const all = new Set([this.currency]);
    for (const p of Object.values(this.options.products ?? {})) for (const c of Object.keys(p.prices ?? {})) all.add(c);
    return [...all];
  }

  checkCurrency(currency: unknown): string {
    if (typeof currency !== 'string' || !this.currencies().includes(currency)) throw bad('The shop does not sell in that currency.', 'UNKNOWN_CURRENCY');
    return currency;
  }

  checkCountry(country: unknown): string {
    if (typeof country !== 'string' || !this.countries.includes(country)) throw bad('The shop does not sell to that country.', 'UNKNOWN_COUNTRY');
    return country;
  }

  isAdmin(ctx: MockContext): boolean {
    return !ctx.user.anonymous && (this.options.administrators ?? [14]).includes(ctx.user.id);
  }

  companyOf(userId: number): { company: MockCompany; role: MockCompanyRole } | undefined {
    for (const company of this.options.companies ?? []) {
      const member = company.members.find((m) => m.userId === userId);
      if (member) return { company, role: member.role };
    }
    return undefined;
  }

  vatFor(product: MockProduct, country: string | null): number {
    if (product.vatPercent !== undefined) return product.vatPercent;
    const rules = this.options.vatRules ?? [{ country: '*', vatPercent: 19 }];
    const wanted = country ?? '*';
    let best = 0;
    let percent = 0;
    for (const rule of rules) {
      const c = rule.country === '*' ? 1 : rule.country === wanted ? 2 : 0;
      const cats = rule.categories ?? [];
      const k = cats.length === 0 ? 1 : product.category !== undefined && cats.includes(product.category) ? 2 : 0;
      const score = c && k ? c * 2 + k - 2 : 0;
      if (score > best) {
        best = score;
        percent = rule.vatPercent;
      }
    }
    return percent;
  }

  /** The product of readable content (NOT_FOUND / NOT_A_PRODUCT otherwise) and its name. */
  product(ctx: MockContext, contentId: unknown): { product: MockProduct; name: string; contentId: number } {
    if (typeof contentId !== 'number' || !Number.isSafeInteger(contentId)) throw notFound('Content');
    const object = ctx.store.object(contentId);
    if (!object || !canRead(ctx, object, ctx.store.mainNode(contentId))) throw notFound('Content');
    const product = this.options.products?.[contentId];
    if (!product) throw bad('The content is not a product.', 'NOT_A_PRODUCT');
    const language = Object.keys(ctx.store.version(object)?.translations ?? {})[0];
    const name = product.name ?? (language ? ctx.store.translation(object, language)?.name : undefined) ?? `Product ${contentId}`;
    return { product, name, contentId };
  }

  /** The caller's unit price of a product: the server's authority. */
  price(ctx: MockContext, contentId: number, product: MockProduct, currency: string, country: string | null, options: { attribute: string; optionId: number }[], quotePrice?: Ratio) {
    const digits = digitsOf(currency);
    const membership = ctx.user.anonymous ? undefined : this.companyOf(ctx.user.id);
    let stored: Ratio | undefined;
    let source: 'PRICE' | 'MULTI_PRICE' | 'PRICE_LIST' | 'QUOTE' = 'PRICE';
    let vatIncluded = product.vatIncluded ?? false;
    let priceList: string | null = null;
    if (quotePrice) {
      stored = quotePrice;
      source = 'QUOTE';
      vatIncluded = false;
    } else {
      const listName = membership?.company.priceList;
      const listed = listName ? this.options.priceLists?.[listName]?.[contentId]?.[currency] : undefined;
      if (listName && listed !== undefined) {
        stored = dec(listed);
        source = 'PRICE_LIST';
        vatIncluded = false;
        priceList = listName;
      } else if (product.prices?.[currency] !== undefined) {
        stored = dec(product.prices[currency]);
        source = 'MULTI_PRICE';
      } else if (product.price !== undefined && currency === this.currency) {
        stored = dec(product.price);
      }
    }
    if (new Set(options.map((o) => o.attribute)).size !== options.length) throw bad('An option field can be chosen once.', 'DUPLICATE_OPTION');
    if (!stored) throw bad('The product has no price in that currency.', 'UNKNOWN_CURRENCY');
    const extras: { attribute: string; optionId: number; value: string; additional: Ratio }[] = [];
    for (const chosen of options) {
      const option = product.options?.find((o) => o.attribute === chosen.attribute && o.id === chosen.optionId);
      if (!option) throw bad('The product has no such option.', 'UNKNOWN_OPTION');
      extras.push({ attribute: option.attribute, optionId: option.id, value: option.value, additional: dec(option.additional) });
      if (source !== 'QUOTE') stored = add(stored, dec(option.additional));
    }
    const vatPercent = this.vatFor(product, country);
    const discountPercent = source === 'PRICE' || source === 'MULTI_PRICE' ? (ctx.user.anonymous ? 0 : (this.options.discounts?.[ctx.user.id] ?? 0)) : 0;
    const net = vatIncluded ? mul(stored, inv(plusPct(vatPercent))) : stored;
    const gross = vatIncluded ? stored : mul(stored, plusPct(vatPercent));
    return {
      exactNet: net,
      exactGross: gross,
      extras,
      value: {
        contentId,
        currency,
        country,
        vatPercent,
        vatIncluded,
        discountPercent,
        unitNet: moneyOut(roundMinor(net, digits), currency),
        unitGross: moneyOut(roundMinor(gross, digits), currency),
        unitNetDiscounted: moneyOut(roundMinor(mul(net, minusPct(discountPercent)), digits), currency),
        unitGrossDiscounted: moneyOut(roundMinor(mul(gross, minusPct(discountPercent)), digits), currency),
        source,
        priceList,
      },
    };
  }

  /** The basket a call works on (token rules), or a new one for the signed-in user when `create`. */
  basketOf(ctx: MockContext, token: unknown, create = false): MockBasket {
    const state = stateOf(ctx.store);
    if (ctx.user.anonymous) {
      if (typeof token !== 'string') throw basketGone();
      const id = state.tokens.get(hashToken(token));
      const basket = id ? state.baskets.get(id) : undefined;
      if (!basket) throw basketGone();
      basket.touched = ctx.now.getTime();
      return basket;
    }
    if (token !== null && token !== undefined) throw bad('A signed-in user works on their own basket: use basketMerge for an anonymous one.', 'TOKEN_NOT_EXPECTED');
    const id = state.userBaskets.get(ctx.user.id);
    const found = id ? state.baskets.get(id) : undefined;
    if (found) return found;
    if (!create) throw basketGone();
    const basket = this.newBasket(ctx, ctx.user.id, this.currency, null);
    state.userBaskets.set(ctx.user.id, basket.id);
    return basket;
  }

  newBasket(ctx: MockContext, userId: number | null, currency: string, country: string | null): MockBasket {
    const basket: MockBasket = { id: `b${randomBytes(9).toString('base64url')}`, userId, currency, country, items: [], nextItem: 1, shippingId: null, quoteId: null, seenPrices: new Map(), touched: ctx.now.getTime() };
    stateOf(ctx.store).baskets.set(basket.id, basket);
    return basket;
  }

  quantity(value: unknown, allowZero: boolean): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1) || value > this.max) {
      throw bad(`A quantity is a whole number from ${allowZero ? 0 : 1} to ${this.max}.`, 'QUANTITY');
    }
    return value;
  }

  shippingFor(basket: MockBasket, subtotalGross: number) {
    const methods = (this.options.shipping ?? []).filter((m) => m.cost[basket.currency] !== undefined && (!m.countries || (basket.country !== null && m.countries.includes(basket.country))));
    return methods.map((m) => {
      const free = m.freeFrom?.[basket.currency];
      const freeMinor = free === undefined ? undefined : amountToMinor(free, basket.currency);
      const net = freeMinor !== undefined && subtotalGross >= freeMinor ? { n: 0n, d: 1n } : dec(m.cost[basket.currency] ?? '0');
      const digits = digitsOf(basket.currency);
      return { id: m.id, name: m.name, vatPercent: m.vatPercent, net: roundMinor(net, digits), gross: roundMinor(mul(net, plusPct(m.vatPercent)), digits) };
    });
  }

  /** The basket priced now, with notices of what changed since the caller last saw it. */
  view(ctx: MockContext, basket: MockBasket) {
    const digits = digitsOf(basket.currency);
    const notices: { code: string; itemId: number | null; message: string }[] = [];
    const items = [];
    const lines: { vatPercent: number; net: number; gross: number }[] = [];
    for (const item of [...basket.items]) {
      let priced;
      let name;
      try {
        const p = this.product(ctx, item.contentId);
        name = p.name;
        priced = this.price(ctx, item.contentId, p.product, basket.currency, basket.country, item.options, item.quotePrice);
      } catch {
        basket.items = basket.items.filter((i) => i !== item);
        notices.push({ code: 'ITEM_REMOVED', itemId: item.id, message: 'An item is no longer for sale and was removed.' });
        continue;
      }
      const factor = mul({ n: BigInt(item.quantity), d: 1n }, minusPct(priced.value.discountPercent));
      const lineNet = roundMinor(mul(priced.exactNet, factor), digits);
      const lineGross = roundMinor(mul(priced.exactGross, factor), digits);
      const seen = basket.seenPrices.get(item.id);
      const now = priced.value.unitGrossDiscounted.amount;
      if (seen !== undefined && seen !== now) notices.push({ code: 'PRICE_CHANGED', itemId: item.id, message: 'The price of an item changed.' });
      basket.seenPrices.set(item.id, now);
      lines.push({ vatPercent: priced.value.vatPercent, net: lineNet, gross: lineGross });
      items.push({
        id: item.id,
        contentId: item.contentId,
        name,
        quantity: item.quantity,
        options: priced.extras.map((e) => ({ attribute: e.attribute, optionId: e.optionId, value: e.value, additional: moneyOut(roundMinor(e.additional, digits), basket.currency) })),
        price: priced.value,
        lineNet: moneyOut(lineNet, basket.currency),
        lineGross: moneyOut(lineGross, basket.currency),
      });
    }
    const subtotalNet = lines.reduce((s, l) => s + l.net, 0);
    const subtotalGross = lines.reduce((s, l) => s + l.gross, 0);
    let shipping = null;
    if (basket.shippingId) {
      shipping = this.shippingFor(basket, subtotalGross).find((m) => m.id === basket.shippingId) ?? null;
      if (!shipping) {
        basket.shippingId = null;
        notices.push({ code: 'SHIPPING_REMOVED', itemId: null, message: 'The shipping method does not ship to the basket\'s country.' });
      }
    }
    const all = shipping ? [...lines, shipping] : lines;
    const groups = new Map<number, { net: number; gross: number }>();
    for (const l of all) {
      const g = groups.get(l.vatPercent) ?? { net: 0, gross: 0 };
      g.net += l.net;
      g.gross += l.gross;
      groups.set(l.vatPercent, g);
    }
    const totalNet = subtotalNet + (shipping?.net ?? 0);
    const totalGross = subtotalGross + (shipping?.gross ?? 0);
    const c = basket.currency;
    return {
      id: basket.id,
      currency: c,
      country: basket.country,
      items,
      itemCount: items.reduce((s, i) => s + i.quantity, 0),
      vat: [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([percent, g]) => ({ percent, net: moneyOut(g.net, c), vat: moneyOut(g.gross - g.net, c), gross: moneyOut(g.gross, c) })),
      subtotalNet: moneyOut(subtotalNet, c),
      subtotalGross: moneyOut(subtotalGross, c),
      shipping: shipping ? { id: shipping.id, name: shipping.name, vatPercent: shipping.vatPercent, net: moneyOut(shipping.net, c), gross: moneyOut(shipping.gross, c) } : null,
      totalNet: moneyOut(totalNet, c),
      totalVat: moneyOut(totalGross - totalNet, c),
      totalGross: moneyOut(totalGross, c),
      notices,
      quoteId: basket.quoteId,
      raw: { lines: items, subtotalGross, totalNet, totalGross, shipping },
    };
  }

  canReadOrder(ctx: MockContext, order: MockOrder): boolean {
    if (ctx.user.anonymous) return false;
    if (this.isAdmin(ctx) || order.userId === ctx.user.id) return true;
    const membership = this.companyOf(ctx.user.id);
    return order.companyId !== null && membership?.company.id === order.companyId && membership.role !== 'BUYER';
  }

  orderOut(ctx: MockContext, order: MockOrder) {
    const c = order.currency;
    const company = order.companyId === null ? null : (this.options.companies ?? []).find((x) => x.id === order.companyId);
    const groups = new Map<number, { net: number; gross: number }>();
    for (const l of [...order.items.map((i) => ({ vatPercent: i.vatPercent, net: i.lineNet, gross: i.lineGross })), ...(order.shipping ? [order.shipping] : [])]) {
      const g = groups.get(l.vatPercent) ?? { net: 0, gross: 0 };
      g.net += l.net;
      g.gross += l.gross;
      groups.set(l.vatPercent, g);
    }
    return {
      id: order.id,
      orderNr: order.orderNr,
      status: order.status,
      statusId: order.statusId,
      statusName: order.status.toLowerCase().replace(/_/g, ' '),
      created: order.created,
      currency: c,
      items: order.items.map((i) => ({ ...i, unitNet: moneyOut(i.unitNet, c), unitGross: moneyOut(i.unitGross, c), lineNet: moneyOut(i.lineNet, c), lineGross: moneyOut(i.lineGross, c) })),
      vat: [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([percent, g]) => ({ percent, net: moneyOut(g.net, c), vat: moneyOut(g.gross - g.net, c), gross: moneyOut(g.gross, c) })),
      shipping: order.shipping ? { ...order.shipping, net: moneyOut(order.shipping.net, c), gross: moneyOut(order.shipping.gross, c) } : null,
      totalNet: moneyOut(order.totalNet, c),
      totalVat: moneyOut(order.totalGross - order.totalNet, c),
      totalGross: moneyOut(order.totalGross, c),
      // personal data: the buyer, their company's approvers and administrators, shop administrators (canReadOrder)
      account: this.canReadOrder(ctx, order) ? order.account : null,
      company: company ? { id: company.id, name: company.name } : null,
      approvedBy: order.approvedBy,
    };
  }

  quoteOut(quote: MockQuote) {
    const digits = digitsOf(quote.currency);
    const priced = quote.items.every((i) => i.unit !== undefined);
    const net = priced ? quote.items.reduce((s, i) => s + roundMinor(mul(i.unit ?? { n: 0n, d: 1n }, { n: BigInt(i.quantity), d: 1n }), digits), 0) : null;
    return {
      id: quote.id,
      status: quote.status,
      created: quote.created,
      validUntil: quote.validUntil,
      note: quote.note,
      currency: quote.currency,
      items: quote.items.map((i) => ({ contentId: i.contentId, name: this.options.products?.[i.contentId]?.name ?? `Product ${i.contentId}`, quantity: i.quantity, unitNet: i.unit ? moneyOut(roundMinor(i.unit, digits), quote.currency) : null, unitGross: null })),
      totalNet: net === null ? null : moneyOut(net, quote.currency),
      totalGross: null,
    };
  }
}

const ACCOUNT_FIELDS = ['firstName', 'lastName', 'email', 'street1', 'street2', 'zip', 'place', 'state', 'country', 'comment'];
const REQUIRED_ACCOUNT = ['firstName', 'lastName', 'email', 'street1', 'zip', 'place', 'country'];

type Resolver = GraphQLFieldResolver<unknown, MockContext, Record<string, unknown>>;

/** The resolvers of the shop pieces (Query and Mutation fields). */
export function shopResolvers(options: MockShopOptions = {}): { Query: Record<string, Resolver>; Mutation: Record<string, Resolver> } {
  const shop = new Shop(options);
  const noKeyWrites = (ctx: MockContext): void => {
    if (ctx.key?.public) throw new MockApiError('FORBIDDEN', 'The API key needs the scope graphql:write for mutations.');
  };
  const out = (ctx: MockContext, basket: MockBasket) => {
    // the extra field raw is not in the schema and never answered
    return shop.view(ctx, basket);
  };
  const change = (run: (ctx: MockContext, basket: MockBasket, args: Record<string, unknown>) => void, create = true): Resolver =>
    (_s, args, ctx) => {
      noKeyWrites(ctx);
      const basket = shop.basketOf(ctx, args['token'], create);
      run(ctx, basket, args);
      return out(ctx, basket);
    };

  return {
    Query: {
      productPrice: (_s, args, ctx) => {
        try {
          const p = shop.product(ctx, args['contentId']);
          const currency = args['currency'] == null ? shop.currency : shop.checkCurrency(args['currency']);
          const country = args['country'] == null ? null : shop.checkCountry(args['country']);
          const options = (args['options'] as { attribute: string; optionId: number }[] | null | undefined) ?? [];
          return shop.price(ctx, p.contentId, p.product, currency, country, options).value;
        } catch (error) {
          if (error instanceof MockApiError && (error.code === 'NOT_FOUND' || (error.extensions?.['reason'] === 'NOT_A_PRODUCT'))) return null;
          throw error;
        }
      },
      productPrices: (_s, args, ctx) => {
        const currency = args['currency'] == null ? shop.currency : shop.checkCurrency(args['currency']);
        const country = args['country'] == null ? null : shop.checkCountry(args['country']);
        const ids = (args['contentIds'] as number[]).slice(0, 100);
        const prices = [];
        for (const id of ids) {
          try {
            const p = shop.product(ctx, id);
            prices.push(shop.price(ctx, p.contentId, p.product, currency, country, []).value);
          } catch {
            // content that cannot be read or has no price in that currency is left out
          }
        }
        return prices;
      },
      basket: (_s, args, ctx) => {
        try {
          return out(ctx, shop.basketOf(ctx, args['token']));
        } catch (error) {
          if (error instanceof MockApiError && error.code === 'NOT_FOUND') return null;
          throw error;
        }
      },
      shippingMethods: (_s, args, ctx) => {
        const basket = shop.basketOf(ctx, args['token'], !ctx.user.anonymous);
        const view = shop.view(ctx, basket);
        return shop.shippingFor(basket, view.raw.subtotalGross).map((m) => ({ ...m, net: moneyOut(m.net, basket.currency), gross: moneyOut(m.gross, basket.currency) }));
      },
      myOrders: (_s, args, ctx) => {
        if (ctx.user.anonymous) throw new MockApiError('FORBIDDEN', 'Sign in to see your orders.');
        const limit = Math.min(Math.max(Number(args['limit'] ?? 20), 1), 100);
        const offset = Math.max(Number(args['offset'] ?? 0), 0);
        const mine = stateOf(ctx.store).orders.filter((o) => o.userId === ctx.user.id).reverse();
        return { totalCount: mine.length, nodes: mine.slice(offset, offset + limit).map((o) => shop.orderOut(ctx, o)) };
      },
      order: (_s, args, ctx) => {
        const order = stateOf(ctx.store).orders.find((o) => o.id === args['id']);
        // NOT_FOUND, never FORBIDDEN: order ids cannot be probed
        if (!order || !shop.canReadOrder(ctx, order)) throw notFound('Order');
        return shop.orderOut(ctx, order);
      },
      orderByReceipt: (_s, args, ctx) => {
        const token = String(args['receiptToken'] ?? '');
        const order = stateOf(ctx.store).orders.find((o) => o.receiptToken.length === token.length && o.receiptToken === token);
        if (!order) throw notFound('Order');
        const view = shop.orderOut(ctx, order);
        return { ...view, account: order.account };
      },
      company: (_s, _args, ctx) => {
        if (ctx.user.anonymous) return null;
        const membership = shop.companyOf(ctx.user.id);
        if (!membership) return null;
        const { company, role } = membership;
        const limit = company.approvalLimit?.[shop.currency];
        return {
          id: company.id,
          name: company.name,
          vatId: company.vatId ?? null,
          role,
          approvalLimit: limit === undefined ? null : moneyOut(amountToMinor(limit, shop.currency) ?? 0, shop.currency),
          priceList: company.priceList ?? null,
          members: role === 'ADMIN' ? company.members.map((m) => ({ userId: m.userId, name: ctx.store.data.users.find((u) => u.id === m.userId)?.name ?? '', role: m.role })) : [],
        };
      },
      quotes: (_s, _args, ctx) => {
        if (ctx.user.anonymous) return [];
        const membership = shop.companyOf(ctx.user.id);
        return stateOf(ctx.store)
          .quotes.filter((q) => q.userId === ctx.user.id || (membership && membership.role !== 'BUYER' && q.companyId === membership.company.id))
          .map((q) => shop.quoteOut(q));
      },
    },
    Mutation: {
      basketCreate: (_s, args, ctx) => {
        noKeyWrites(ctx);
        const currency = args['currency'] == null ? shop.currency : shop.checkCurrency(args['currency']);
        const country = args['country'] == null ? null : shop.checkCountry(args['country']);
        const state = stateOf(ctx.store);
        if (!ctx.user.anonymous) {
          const basket = shop.basketOf(ctx, null, true);
          basket.currency = currency;
          if (country) basket.country = country;
          return { basket: out(ctx, basket), token: null };
        }
        const now = ctx.now.getTime();
        const hits = (state.creates.get(ctx.address) ?? []).filter((t) => t > now - 60_000);
        if (hits.length >= (options.basketsPerMinute ?? 30)) throw new MockApiError('RATE_LIMITED', 'Too many new baskets; try again later.', { retryAfter: 60 });
        hits.push(now);
        state.creates.set(ctx.address, hits);
        const basket = shop.newBasket(ctx, null, currency, country);
        const token = newToken();
        state.tokens.set(hashToken(token), basket.id);
        return { basket: out(ctx, basket), token };
      },
      basketAddItem: change((ctx, basket, args) => {
        const p = shop.product(ctx, args['contentId']);
        const quantity = shop.quantity(args['quantity'] ?? 1, false);
        const options = ((args['options'] as { attribute: string; optionId: number }[] | null | undefined) ?? []).map((o) => ({ attribute: o.attribute, optionId: o.optionId }));
        // validates currency and options before anything is stored
        shop.price(ctx, p.contentId, p.product, basket.currency, basket.country, options);
        const same = basket.items.find((i) => i.contentId === p.contentId && !i.quotePrice && JSON.stringify(i.options) === JSON.stringify(options));
        if (same) same.quantity = shop.quantity(same.quantity + quantity, false);
        else basket.items.push({ id: basket.nextItem++, contentId: p.contentId, quantity, options });
      }),
      basketUpdateItem: change((_ctx, basket, args) => {
        const item = basket.items.find((i) => i.id === args['itemId']);
        if (!item) throw notFound('Basket item');
        const quantity = shop.quantity(args['quantity'], true);
        // a line of a quote keeps the quoted quantity (it can only be removed)
        if (item.quotePrice && quantity !== 0) throw bad('A line of a quote keeps its quantity.', 'QUOTE_LINE');
        if (quantity === 0) basket.items = basket.items.filter((i) => i !== item);
        else item.quantity = quantity;
        if (!basket.items.some((i) => i.quotePrice)) basket.quoteId = null;
      }, false),
      basketRemoveItem: change((_ctx, basket, args) => {
        if (!basket.items.some((i) => i.id === args['itemId'])) throw notFound('Basket item');
        basket.items = basket.items.filter((i) => i.id !== args['itemId']);
        if (!basket.items.some((i) => i.quotePrice)) basket.quoteId = null;
      }, false),
      basketSetCountry: change((_ctx, basket, args) => {
        basket.country = shop.checkCountry(args['country']);
      }),
      basketSetCurrency: change((ctx, basket, args) => {
        const currency = shop.checkCurrency(args['currency']);
        if (basket.quoteId !== null && currency !== basket.currency) throw bad('A basket of a quote keeps the quote\'s currency.', 'UNKNOWN_CURRENCY');
        for (const item of basket.items) {
          const p = shop.product(ctx, item.contentId);
          shop.price(ctx, item.contentId, p.product, currency, basket.country, item.options, item.quotePrice);
        }
        basket.currency = currency;
        basket.seenPrices.clear();
      }),
      basketSetShipping: change((ctx, basket, args) => {
        const view = shop.view(ctx, basket);
        if (!shop.shippingFor(basket, view.raw.subtotalGross).some((m) => m.id === args['methodId'])) throw bad('No such shipping method for the basket.', 'UNKNOWN_SHIPPING');
        basket.shippingId = String(args['methodId']);
      }),
      basketMerge: (_s, args, ctx) => {
        noKeyWrites(ctx);
        if (ctx.user.anonymous) throw new MockApiError('FORBIDDEN', 'Sign in to merge a basket.');
        const state = stateOf(ctx.store);
        const hash = hashToken(String(args['token'] ?? ''));
        const fromId = state.tokens.get(hash);
        const from = fromId ? state.baskets.get(fromId) : undefined;
        if (!from) throw basketGone();
        const target = shop.basketOf(ctx, null, true);
        for (const item of from.items) {
          const same = target.items.find((i) => i.contentId === item.contentId && !i.quotePrice && JSON.stringify(i.options) === JSON.stringify(item.options));
          if (same) same.quantity = Math.min(same.quantity + item.quantity, shop.max);
          else target.items.push({ id: target.nextItem++, contentId: item.contentId, quantity: item.quantity, options: item.options });
        }
        if (!target.country) target.country = from.country;
        state.tokens.delete(hash);
        state.baskets.delete(from.id);
        return out(ctx, target);
      },
      checkout: (_s, args, ctx) => {
        noKeyWrites(ctx);
        if (ctx.user.anonymous && options.anonymousCheckout === false) throw new MockApiError('FORBIDDEN', 'Sign in to order.');
        const state = stateOf(ctx.store);
        const key = String(args['idempotencyKey'] ?? '');
        if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) throw bad('idempotencyKey: 8 to 128 letters, digits, - or _.', 'IDEMPOTENCY_KEY');
        const caller = ctx.user.anonymous ? `token:${hashToken(String(args['token'] ?? ''))}` : `user:${ctx.user.id}`;
        const done = state.idempotency.get(`${caller}:${key}`);
        if (done !== undefined) {
          const order = state.orders.find((o) => o.id === done);
          // a replay answers the original order with its original payment step
          if (order) return { order: { ...shop.orderOut(ctx, order), account: order.account }, receiptToken: order.receiptToken, payment: state.payments.get(order.id) ?? null };
        }
        const basket = shop.basketOf(ctx, args['token']);
        if (basket.quoteId !== null) {
          // the offer's validUntil holds until the order is placed, not only until quoteAccept
          const quote = state.quotes.find((q) => q.id === basket.quoteId);
          if (!quote || (quote.validUntil && Date.parse(quote.validUntil) < ctx.now.getTime())) {
            if (quote) quote.status = 'EXPIRED';
            throw bad('The quote expired.', 'QUOTE_EXPIRED');
          }
        }
        const account = (args['account'] ?? {}) as Record<string, unknown>;
        const fieldErrors = [];
        for (const field of REQUIRED_ACCOUNT) if (typeof account[field] !== 'string' || String(account[field]).trim() === '') fieldErrors.push({ field, code: 'REQUIRED', message: 'Required.' });
        for (const field of ACCOUNT_FIELDS) if (typeof account[field] === 'string' && String(account[field]).length > 255) fieldErrors.push({ field, code: 'TOO_LONG', message: 'At most 255 characters.' });
        if (typeof account['email'] === 'string' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account['email'])) fieldErrors.push({ field: 'email', code: 'INVALID_EMAIL', message: 'Not an e-mail address.' });
        if (typeof account['country'] === 'string' && !shop.countries.includes(account['country'])) fieldErrors.push({ field: 'country', code: 'UNKNOWN_COUNTRY', message: 'The shop does not sell to that country.' });
        if (fieldErrors.length > 0) throw new MockApiError('BAD_USER_INPUT', 'The account data is not complete.', { reason: 'ACCOUNT', fieldErrors });
        // VAT is charged for the delivery country
        basket.country = String(account['country']);
        const view = shop.view(ctx, basket);
        if (view.items.length === 0) throw bad('The basket is empty.', 'EMPTY_BASKET');
        const expected = amountToMinor(String(args['expectedTotal'] ?? ''), basket.currency);
        if (expected !== view.raw.totalGross) {
          throw bad('The total changed; show the basket again.', 'PRICE_CHANGED', { totalGross: view.totalGross });
        }
        const membership = ctx.user.anonymous ? undefined : shop.companyOf(ctx.user.id);
        // fails closed: a company with limits but none in the basket's currency needs approval for every BUYER order
        const limits = membership?.company.approvalLimit ?? {};
        const limitText = limits[basket.currency];
        const limit = limitText === undefined ? undefined : amountToMinor(limitText, basket.currency);
        const hasLimits = Object.keys(limits).length > 0;
        const needsApproval = membership?.role === 'BUYER' && hasLimits && (limit === undefined || view.raw.totalGross > limit);
        const status = needsApproval ? 'AWAITING_APPROVAL' : options.payment ? 'AWAITING_PAYMENT' : 'PENDING';
        const id = state.orders.length + 1;
        const order: MockOrder = {
          id,
          orderNr: 1000 + id,
          userId: ctx.user.id,
          companyId: membership?.company.id ?? null,
          status,
          statusId: STATUS_IDS[status] ?? 0,
          created: ctx.now.toISOString(),
          currency: basket.currency,
          items: view.items.map((i) => ({
            contentId: i.contentId,
            name: i.name,
            quantity: i.quantity,
            vatPercent: i.price.vatPercent,
            discountPercent: i.price.discountPercent,
            unitNet: i.price.unitNetDiscounted.minor,
            unitGross: i.price.unitGrossDiscounted.minor,
            lineNet: i.lineNet.minor,
            lineGross: i.lineGross.minor,
          })),
          shipping: view.raw.shipping,
          totalNet: view.raw.totalNet,
          totalGross: view.raw.totalGross,
          account: Object.fromEntries(ACCOUNT_FIELDS.map((f) => [f, typeof account[f] === 'string' ? String(account[f]) : null])),
          receiptToken: newToken(),
          approvedBy: null,
        };
        state.orders.push(order);
        state.idempotency.set(`${caller}:${key}`, id);
        // the basket is checked out: its token and the user's link end
        state.baskets.delete(basket.id);
        for (const [hash, basketId] of state.tokens) if (basketId === basket.id) state.tokens.delete(hash);
        if (basket.userId !== null) state.userBaskets.delete(basket.userId);
        const payment = options.payment && !needsApproval
          ? { gateway: options.payment.gateway, redirectUrl: options.payment.redirectUrl ? `${options.payment.redirectUrl}${options.payment.redirectUrl.includes('?') ? '&' : '?'}order=${id}` : null, clientSecret: options.payment.clientSecret ?? null }
          : null;
        if (payment) state.payments.set(id, payment);
        // the buyer placing the order sees its account data
        return { order: { ...shop.orderOut(ctx, order), account: order.account }, receiptToken: order.receiptToken, payment };
      },
      quoteRequest: (_s, args, ctx) => {
        noKeyWrites(ctx);
        if (ctx.user.anonymous) throw new MockApiError('FORBIDDEN', 'Sign in to request a quote.');
        const membership = shop.companyOf(ctx.user.id);
        if (!membership) throw new MockApiError('FORBIDDEN', 'Quotes are for company accounts.');
        const basket = shop.basketOf(ctx, args['token']);
        if (basket.items.length === 0) throw bad('The basket is empty.', 'EMPTY_BASKET');
        const note = args['note'] == null ? null : String(args['note']).slice(0, 2000);
        const state = stateOf(ctx.store);
        const quote: MockQuote = { id: state.quotes.length + 1, companyId: membership.company.id, userId: ctx.user.id, status: 'REQUESTED', created: ctx.now.toISOString(), validUntil: null, note, currency: basket.currency, items: basket.items.map((i) => ({ contentId: i.contentId, quantity: i.quantity })) };
        state.quotes.push(quote);
        return shop.quoteOut(quote);
      },
      quoteAccept: (_s, args, ctx) => {
        noKeyWrites(ctx);
        if (ctx.user.anonymous) throw notFound('Quote');
        const membership = shop.companyOf(ctx.user.id);
        const quote = stateOf(ctx.store).quotes.find((q) => q.id === args['id'] && (q.userId === ctx.user.id || (membership && membership.role !== 'BUYER' && q.companyId === membership.company.id)));
        if (!quote) throw notFound('Quote');
        if (quote.status !== 'OFFERED') throw bad('Only an offered quote can be accepted.', 'QUOTE_STATUS');
        if (quote.validUntil && Date.parse(quote.validUntil) < ctx.now.getTime()) {
          quote.status = 'EXPIRED';
          throw bad('The quote expired.', 'QUOTE_EXPIRED');
        }
        // accepted once: the quote's state changes now, a second quoteAccept is QUOTE_STATUS
        quote.status = 'ACCEPTED';
        const basket = shop.basketOf(ctx, null, true);
        basket.items = quote.items.map((i, index) => ({ id: basket.nextItem + index, contentId: i.contentId, quantity: i.quantity, options: [], ...(i.unit ? { quotePrice: i.unit } : {}) }));
        basket.nextItem += quote.items.length;
        basket.currency = quote.currency;
        basket.quoteId = quote.id;
        basket.seenPrices.clear();
        return out(ctx, basket);
      },
      orderApprove: (_s, args, ctx) => {
        noKeyWrites(ctx);
        const order = stateOf(ctx.store).orders.find((o) => o.id === args['id']);
        if (!order || !shop.canReadOrder(ctx, order)) throw notFound('Order');
        const membership = ctx.user.anonymous ? undefined : shop.companyOf(ctx.user.id);
        const approver = membership && membership.company.id === order.companyId && membership.role !== 'BUYER' && order.userId !== ctx.user.id;
        if (!approver) throw new MockApiError('FORBIDDEN', 'Only an approver of the company may approve its orders, never the buyer.', { reason: 'NOT_APPROVER' });
        if (order.status !== 'AWAITING_APPROVAL') throw bad('The order does not wait for approval.', 'ORDER_STATUS');
        const approve = args['approve'] !== false;
        order.status = approve ? (options.payment ? 'AWAITING_PAYMENT' : 'PENDING') : 'CANCELLED';
        order.statusId = STATUS_IDS[order.status] ?? 0;
        order.approvedBy = approve ? ctx.user.id : null;
        return shop.orderOut(ctx, order);
      },
    },
  };
}

/** The orders the shop stored, oldest first (copies). */
export function shopOrdersOf(store: MockStore): MockOrder[] {
  return structuredClone(stateOf(store).orders);
}

/**
 * The shop answers a quote (what the administration does): net unit prices per content id, valid until a time.
 */
export function offerQuoteIn(store: MockStore, id: number, prices: Record<number, string>, validUntil: string | null = null): void {
  const quote = stateOf(store).quotes.find((q) => q.id === id);
  if (!quote) throw new TypeError(`no quote ${id}`);
  for (const item of quote.items) {
    const price = prices[item.contentId];
    if (price === undefined) throw new TypeError(`the quote ${id} needs a price for content ${item.contentId}`);
    item.unit = dec(price);
  }
  quote.status = 'OFFERED';
  quote.validUntil = validUntil;
}

/**
 * The SDL of the shop pieces, added to the schema by the server option `shop`.
 *
 * @example
 * ```ts
 * import { DEFAULT_SCHEMA, SHOP_SCHEMA } from '@exponentialcms/mock';
 *
 * // the option shop adds these types; a schema of your own can carry them too
 * const sdl = `${DEFAULT_SCHEMA}\n${SHOP_SCHEMA}`;
 * ```
 */
export const SHOP_SCHEMA = `
"An amount of money: exact, in the minor unit of its currency (cents)."
type Money {
  "ISO 4217 code: EUR."
  currency: String!
  "The amount in minor units: 1999 for 19.99 EUR."
  minor: Int!
  "Digits after the decimal point of the currency (2 for EUR, 0 for JPY)."
  fractionDigits: Int!
  "The amount as an exact decimal string: 19.99."
  amount: String!
}
enum PriceSource { PRICE MULTI_PRICE PRICE_LIST QUOTE }
"The price of a product for the caller: their country, currency, discount rules and price list."
type ProductPrice {
  contentId: Int!
  currency: String!
  country: String
  vatPercent: Float!
  vatIncluded: Boolean!
  discountPercent: Float!
  unitNet: Money!
  unitGross: Money!
  unitNetDiscounted: Money!
  unitGrossDiscounted: Money!
  source: PriceSource!
  priceList: String
}
type VatLine { percent: Float! net: Money! vat: Money! gross: Money! }
type BasketItemOption { attribute: String! optionId: Int! value: String! additional: Money! }
type BasketItem { id: Int! contentId: Int! name: String! quantity: Int! options: [BasketItemOption!]! price: ProductPrice! lineNet: Money! lineGross: Money! }
type ShippingMethod { id: String! name: String! vatPercent: Float! net: Money! gross: Money! }
type BasketNotice { code: String! itemId: Int message: String! }
type Basket {
  id: String!
  currency: String!
  country: String
  items: [BasketItem!]!
  itemCount: Int!
  vat: [VatLine!]!
  subtotalNet: Money!
  subtotalGross: Money!
  shipping: ShippingMethod
  totalNet: Money!
  totalVat: Money!
  totalGross: Money!
  notices: [BasketNotice!]!
  quoteId: Int
}
type BasketPayload { basket: Basket! token: String }
input BasketOptionInput { attribute: String! optionId: Int! }
input CheckoutAccountInput {
  firstName: String! lastName: String! email: String! street1: String! street2: String
  zip: String! place: String! state: String country: String! comment: String
}
type PaymentStep { gateway: String! redirectUrl: String clientSecret: String }
enum OrderStatus {
  UNDEFINED PENDING PROCESSING DELIVERED AWAITING_PAYMENT PAID PAYMENT_FAILED ON_HOLD BACKORDERED PACKED SHIPPED
  READY_FOR_PICKUP COMPLETED CANCELLED RETURN_REQUESTED RETURNED PARTIALLY_REFUNDED REFUNDED AWAITING_APPROVAL CUSTOM
}
type OrderItem { contentId: Int name: String! quantity: Int! vatPercent: Float! discountPercent: Float! unitNet: Money! unitGross: Money! lineNet: Money! lineGross: Money! }
type OrderAccount { firstName: String! lastName: String! email: String! street1: String! street2: String zip: String! place: String! state: String country: String! comment: String }
type OrderCompany { id: Int! name: String! }
type Order {
  id: Int!
  orderNr: Int!
  status: OrderStatus!
  statusId: Int!
  statusName: String!
  created: String!
  currency: String!
  items: [OrderItem!]!
  vat: [VatLine!]!
  shipping: ShippingMethod
  totalNet: Money!
  totalVat: Money!
  totalGross: Money!
  account: OrderAccount
  company: OrderCompany
  approvedBy: Int
}
type OrderList { totalCount: Int! nodes: [Order!]! }
type CheckoutPayload { order: Order! receiptToken: String! payment: PaymentStep }
enum CompanyRole { BUYER APPROVER ADMIN }
type CompanyMember { userId: Int! name: String! role: CompanyRole! }
type Company { id: Int! name: String! vatId: String role: CompanyRole! approvalLimit: Money priceList: String members: [CompanyMember!]! }
enum QuoteStatus { REQUESTED OFFERED ACCEPTED DECLINED EXPIRED }
type QuoteItem { contentId: Int! name: String! quantity: Int! unitNet: Money unitGross: Money }
type Quote { id: Int! status: QuoteStatus! created: String! validUntil: String note: String currency: String! items: [QuoteItem!]! totalNet: Money totalGross: Money }
extend type Query {
  productPrice(contentId: Int!, currency: String, country: String, quantity: Int = 1, options: [BasketOptionInput!]): ProductPrice
  productPrices(contentIds: [Int!]!, currency: String, country: String): [ProductPrice!]!
  basket(token: String): Basket
  shippingMethods(token: String): [ShippingMethod!]!
  myOrders(limit: Int = 20, offset: Int = 0): OrderList!
  order(id: Int!): Order
  orderByReceipt(receiptToken: String!): Order
  company: Company
  quotes: [Quote!]!
}
extend type Mutation {
  basketCreate(currency: String, country: String): BasketPayload!
  basketAddItem(token: String, contentId: Int!, quantity: Int! = 1, options: [BasketOptionInput!]): Basket!
  basketUpdateItem(token: String, itemId: Int!, quantity: Int!): Basket!
  basketRemoveItem(token: String, itemId: Int!): Basket!
  basketSetCountry(token: String, country: String!): Basket!
  basketSetCurrency(token: String, currency: String!): Basket!
  basketSetShipping(token: String, methodId: String!): Basket!
  basketMerge(token: String!): Basket!
  checkout(token: String, account: CheckoutAccountInput!, expectedTotal: String!, idempotencyKey: String!): CheckoutPayload!
  quoteRequest(token: String, note: String): Quote!
  quoteAccept(id: Int!): Basket!
  orderApprove(id: Int!, approve: Boolean! = true): Order!
}
`;
