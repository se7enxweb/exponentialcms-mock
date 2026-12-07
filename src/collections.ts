/**
 * Information collection over the API: the mutation submitCollection, a proposed kernel piece (not in Exponential
 * 6.0.15; see @exponentialcms/forms, docs/design.md). It follows the rules proposed there, in their order: the
 * content exists and may be read (NOT_FOUND either way), its class has collector fields, anonymous callers only where
 * the site collects anonymous data, limits per caller and per object, the honeypot (answered COLLECTED, nothing
 * stored), the captcha, every field validated by the rules of its datatype before anything is stored (BAD_USER_INPUT
 * with extensions.fieldErrors), the user data handling (multiple, unique, overwrite), and the idempotency key.
 *
 * An anonymous caller never learns a collection id, and no error names a value.
 */

import type { GraphQLFieldResolver } from 'graphql';
import type { ClassFieldInfo, ClassInfo } from './classes.js';
import { canRead, classOf, type MockContext } from './context.js';
import { MockApiError } from './errors.js';
import type { MockStore } from './store.js';

/**
 * The settings of information collection (collect.ini and the proposed piece's limits).
 *
 * @example
 * ```ts
 * import { createMockServer, mockSite, type MockCollectionOptions } from '@exponentialcms/mock';
 *
 * const collections: MockCollectionOptions = { anonymous: true, userData: 'unique', perCaller: 5, windowSeconds: 600, redirects: { feedback_form: '/thanks' } };
 * const mock = createMockServer({ site: mockSite().content('feedback_form', { name: 'Contact' }), collections });
 * ```
 */
export interface MockCollectionOptions {
  /** CollectAnonymousData (default true); a class identifier => boolean map overrides it per class. */
  anonymous?: boolean | Record<string, boolean>;
  /** CollectionUserData: multiple (default), unique or overwrite; or per class. */
  userData?: MockCollectionUserData | Record<string, MockCollectionUserData>;
  /** Submissions of one caller to one object per window (default 5). */
  perCaller?: number;
  /** Submissions to one object per window from everyone (default 50). */
  perObject?: number;
  /** The window in seconds (default 600). */
  windowSeconds?: number;
  /** Classes that need a captcha token besides those with a captcha field (hcaptcha, recaptcha). */
  captchaClasses?: string[];
  /** Verifies a captcha token (default: the token test-captcha-pass is valid, any other is not). */
  verifyCaptcha?: (token: string) => boolean;
  /** Where the site sends the visitor after a submission: class identifier => path. */
  redirects?: Record<string, string>;
  /**
   * Socket addresses of proxies whose X-Forwarded-For is trusted for the per-caller limits (local: the fetch of the
   * mock). A key with the scope collect:proxy is trusted too. Any other X-Forwarded-For is ignored.
   */
  trustedProxies?: string[];
}

/**
 * collect.ini CollectionUserData: whether a user submits a form many times (multiple), once (unique) or replaces the
 * earlier submission (overwrite).
 *
 * @example
 * ```ts
 * import { createMockServer, type MockCollectionUserData } from '@exponentialcms/mock';
 *
 * const once: MockCollectionUserData = 'unique'; // a second submission of the same user is refused
 * const mock = createMockServer({ collections: { userData: { feedback_form: once } } });
 * ```
 */
export type MockCollectionUserData = 'multiple' | 'unique' | 'overwrite';

/**
 * A stored collection, as a test reads it back with mock.collections().
 *
 * @example
 * ```ts
 * import type { MockCollection } from '@exponentialcms/mock';
 *
 * const stored: MockCollection[] = mock.collections(50);
 * console.log(stored[0]?.values['email']);
 * ```
 */
export interface MockCollection {
  id: number;
  contentId: number;
  classIdentifier: string;
  /** Who sent it: user:<id> for a signed-in user, else the caller's address. */
  creator: string;
  /** The user id (the anonymous user's for anonymous callers). */
  userId: number;
  /** The values by attribute identifier, in the input format. */
  values: Record<string, string>;
  created: string;
  modified: string;
}

/**
 * A field error of a refused submission (extensions.fieldErrors).
 *
 * @example
 * ```ts
 * import { validateCollectedValue, type MockFieldError } from '@exponentialcms/mock';
 *
 * const email = mock.classes.find((c) => c.identifier === 'feedback_form')?.fields.find((f) => f.identifier === 'email');
 * const error: MockFieldError | undefined = email ? validateCollectedValue(email, 'not an address') : undefined;
 * console.log(error?.code); // INVALID_EMAIL
 * ```
 */
export interface MockFieldError {
  field: string;
  code: string;
  message: string;
}

interface CollectionState {
  collections: MockCollection[];
  nextId: number;
  hits: Map<string, number[]>;
  answers: Map<string, { at: number; answer: CollectionAnswer }>;
}

interface CollectionAnswer {
  status: 'COLLECTED' | 'UPDATED';
  collectionId: number | null;
  redirectUrl: string | null;
}

const states = new WeakMap<MockStore, CollectionState>();

function stateOf(store: MockStore): CollectionState {
  let state = states.get(store);
  if (!state) {
    state = { collections: [], nextId: 1, hits: new Map(), answers: new Map() };
    states.set(store, state);
  }
  return state;
}

/** The collections stored so far (a copy), oldest first. */
export function collectionsOf(store: MockStore): MockCollection[] {
  return stateOf(store).collections.map((c) => ({ ...c, values: { ...c.values } }));
}

/**
 * The root fields of Mutation open to anonymous callers (anonymousMutationFields() of the proposed piece).
 *
 * @example
 * ```ts
 * import { ANONYMOUS_MUTATION_FIELDS } from '@exponentialcms/mock';
 *
 * console.log(ANONYMOUS_MUTATION_FIELDS.has('submitCollection')); // true
 * ```
 */
export const ANONYMOUS_MUTATION_FIELDS: ReadonlySet<string> = new Set(['submitCollection']);

const CAPTCHA_DATATYPES = new Set(['hcaptcha', 'recaptcha']);
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,128}$/;
const IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000;
const MAX_VALUE_LENGTH = 65_535;
// eZMail::REGEXP, anchored, without control characters
const EMAIL =
  /^(("[^"\f\n\r\t\v\b]+")|([A-Za-z0-9_!#$%&'*+\-~/^`|{}]+(\.[A-Za-z0-9_!#$%&'*+\-~/^`|{}]+)*))@((\[(((25[0-5])|(2[0-4][0-9])|([0-1]?[0-9]?[0-9]))\.){3}((25[0-5])|(2[0-4][0-9])|([0-1]?[0-9]?[0-9]))\])|((((25[0-5])|(2[0-4][0-9])|([0-1]?[0-9]?[0-9]))\.){3}((25[0-5])|(2[0-4][0-9])|([0-1]?[0-9]?[0-9])))|((([A-Za-z0-9-])+\.)+[A-Za-z-]{2,}))$/;

function perClass<T>(setting: T | Record<string, T> | undefined, identifier: string, fallback: T): T {
  if (setting === undefined) return fallback;
  if (typeof setting === 'object' && setting !== null) return (setting as Record<string, T>)[identifier] ?? fallback;
  return setting;
}

function fieldError(field: string, code: string, message: string): MockFieldError {
  return { field, code, message };
}

/**
 * Validates one value by the collection rule of its datatype; undefined when it is valid.
 *
 * @example
 * ```ts
 * import { validateCollectedValue } from '@exponentialcms/mock';
 *
 * const field = mock.classes.find((c) => c.identifier === 'feedback_form')?.fields.find((f) => f.identifier === 'sender_name');
 * if (field) console.log(validateCollectedValue(field, '')?.code); // REQUIRED
 * ```
 */
export function validateCollectedValue(field: ClassFieldInfo, value: string | undefined): MockFieldError | undefined {
  const id = field.identifier;
  const text = value ?? '';
  const empty = text.trim() === '';
  if ([...text].length > MAX_VALUE_LENGTH) return fieldError(id, 'TOO_LONG', `The input text is too long. The maximum number of characters allowed is ${MAX_VALUE_LENGTH}.`);
  switch (field.datatype) {
    case 'ezstring': {
      if (empty) return field.required ? fieldError(id, 'REQUIRED', 'Input required.') : undefined;
      const max = field.constraints.maxLength;
      if (max !== null && [...text].length > max) return fieldError(id, 'TOO_LONG', `The input text is too long. The maximum number of characters allowed is ${max}.`);
      return undefined;
    }
    case 'eztext':
      return empty && field.required ? fieldError(id, 'REQUIRED', 'Input required.') : undefined;
    case 'ezemail': {
      if (empty) return field.required ? fieldError(id, 'REQUIRED', 'The email address is empty.') : undefined;
      const address = text.trim();
      // eslint-disable-next-line no-control-regex
      if (/[\x00-\x1F\x7F]/.test(address) || !EMAIL.test(address)) return fieldError(id, 'INVALID_EMAIL', 'The email address is not valid.');
      return undefined;
    }
    case 'ezinteger': {
      // the kernel removes spaces from a posted number (postedNumber): "1 000" is 1000
      const trimmed = text.replace(/ /g, '');
      if (trimmed === '') return field.required ? fieldError(id, 'REQUIRED', 'Input required.') : undefined;
      if (!/^-?[0-9]+$/.test(trimmed)) return fieldError(id, 'NOT_INTEGER', 'The input is not a valid integer.');
      const n = Number(trimmed);
      if (n < -2147483648 || n > 2147483647) return fieldError(id, 'OUT_OF_RANGE', 'The number is not within the required range -2147483648 - 2147483647');
      const { minValue: min, maxValue: max } = field.constraints;
      if ((min !== null && n < min) || (max !== null && n > max)) {
        // the kernel's three messages: both limits, only a minimum, only a maximum
        const message = min !== null && max !== null ? `The number is not within the required range ${min} - ${max}` : min !== null ? `The number must be greater than ${min}` : `The number must be less than ${max ?? ''}`;
        return fieldError(id, 'OUT_OF_RANGE', message);
      }
      return undefined;
    }
    case 'ezboolean':
      if (text !== '' && text !== '0' && text !== '1') return fieldError(id, 'INVALID_VALUE', 'A checkbox takes 1 or 0.');
      return field.required && text !== '1' ? fieldError(id, 'REQUIRED', 'Input required.') : undefined;
    case 'ezselection': {
      const ids = empty ? [] : text.split(',').map((p) => p.trim());
      const known = new Set(field.options.map((o) => String(o.id)));
      if (ids.some((p) => !known.has(p))) return fieldError(id, 'UNKNOWN_OPTION', 'The option does not exist.');
      if (ids.length > 1 && !field.constraints.multiple) return fieldError(id, 'INVALID_VALUE', 'Only one option may be chosen.');
      return ids.length === 0 && field.required ? fieldError(id, 'REQUIRED', 'Input required.') : undefined;
    }
    case 'ezdate':
    case 'ezdatetime':
    case 'eztime': {
      if (empty) return field.required ? fieldError(id, 'REQUIRED', 'Missing date input.') : undefined;
      return validDateTime(field.datatype, text.trim()) ? undefined : fieldError(id, 'INVALID_DATE', 'The date is not valid.');
    }
    case 'ezcountry': {
      const codes = empty ? [] : text.split(',').map((p) => p.trim());
      if (codes.some((c) => !/^[A-Z]{2}$/.test(c))) return fieldError(id, 'INVALID_VALUE', 'The country is not valid.');
      if (codes.length > 1 && !field.constraints.multiple) return fieldError(id, 'INVALID_VALUE', 'Only one country may be chosen.');
      return codes.length === 0 && field.required ? fieldError(id, 'REQUIRED', 'Input required.') : undefined;
    }
    default:
      return fieldError(id, 'INVALID_VALUE', `The datatype ${field.datatype} cannot be collected over the API.`);
  }
}

function validDateTime(datatype: string, text: string): boolean {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/;
  const time = /^([01]\d|2[0-3]):([0-5]\d)$/;
  if (datatype === 'eztime') return time.test(text);
  const [day, clock] = datatype === 'ezdatetime' ? text.split('T') : [text, undefined];
  const m = date.exec(day ?? '');
  if (!m) return false;
  if (datatype === 'ezdatetime' && !time.test(clock ?? '')) return false;
  // as PHP's checkdate(): no year 0, and years 1 to 99 are those years (Date would read them as 1901 to 1999)
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1 || mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return d <= ([31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1] ?? 0);
}

/** Who a caller is, for the limits and the idempotency keys. */
function callerOf(ctx: MockContext): string {
  // a server-side form handler with collect:proxy counts each visitor by the address it passes (callerAddress())
  if (ctx.key && (ctx.key.scopes ?? []).includes('collect:proxy')) return `ip:${ctx.address}`;
  if (!ctx.user.anonymous) return `user:${ctx.user.id}`;
  if (ctx.key) return `key:${ctx.key.key}`;
  return `ip:${ctx.address}`;
}

function hit(state: CollectionState, key: string, limit: number, windowMs: number, now: number): number | undefined {
  // counters of callers that went quiet are dropped, so a long run does not keep one per address ever seen
  if (state.hits.size > 1000) {
    for (const [k, times] of state.hits) {
      if (times.every((t) => now - t >= windowMs)) state.hits.delete(k);
    }
  }
  const times = (state.hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (times.length >= limit) {
    state.hits.set(key, times);
    const oldest = times[0] ?? now;
    return Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
  }
  times.push(now);
  state.hits.set(key, times);
  return undefined;
}

function rateLimited(retryAfter: number): MockApiError {
  return new MockApiError('RATE_LIMITED', `Too many submissions of this form. Try again in ${retryAfter} seconds.`, { retryAfter });
}

function inputValues(raw: unknown): { values: Map<string, string | undefined>; twice: string | undefined } {
  const values = new Map<string, string | undefined>();
  let twice: string | undefined;
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const identifier = String(record['identifier']);
    if (values.has(identifier)) twice = identifier;
    values.set(identifier, typeof record['value'] === 'string' ? record['value'] : undefined);
  }
  return { values, twice };
}

function collect(ctx: MockContext, args: Record<string, unknown>, options: MockCollectionOptions): CollectionAnswer {
  const contentId = typeof args['contentId'] === 'number' ? args['contentId'] : 0;
  const object = ctx.store.object(contentId);
  const node = object ? ctx.store.mainNode(object.id) : undefined;
  const info: ClassInfo | undefined = object ? classOf(ctx, object) : undefined;
  if (!object || !info || !canRead(ctx, object, node)) {
    throw new MockApiError('NOT_FOUND', `Content ${contentId} does not exist, or you may not read it.`);
  }
  const collectors = info.fields.filter((f) => f.informationCollector);
  if (collectors.length === 0) throw new MockApiError('BAD_USER_INPUT', `Content ${contentId} has no form: its class collects no information.`, { reason: 'not_a_form' });
  if (ctx.user.anonymous && !perClass(options.anonymous, info.identifier, true)) {
    throw new MockApiError('FORBIDDEN', 'Sign in to send this form.', { reason: 'anonymous' });
  }

  const state = stateOf(ctx.store);
  const now = ctx.now.getTime();
  const caller = callerOf(ctx);
  const key = typeof args['idempotencyKey'] === 'string' ? args['idempotencyKey'] : undefined;
  if (key !== undefined && !IDEMPOTENCY_KEY.test(key)) {
    throw new MockApiError('BAD_USER_INPUT', 'The idempotency key takes 8 to 128 of A-Z a-z 0-9 _ -.', { reason: 'idempotency_key' });
  }
  const answerKey = key === undefined ? undefined : `${caller}|${contentId}|${key}`;
  for (const [k, v] of state.answers) {
    if (now - v.at > IDEMPOTENCY_TTL_MS) state.answers.delete(k);
  }
  const earlier = answerKey === undefined ? undefined : state.answers.get(answerKey);
  if (earlier) return earlier.answer;

  const windowMs = (options.windowSeconds ?? 600) * 1000;
  const wait = hit(state, `caller|${caller}|${contentId}`, options.perCaller ?? 5, windowMs, now) ?? hit(state, `object|${contentId}`, options.perObject ?? 50, windowMs, now);
  if (wait !== undefined) throw rateLimited(wait);

  const remember = (answer: CollectionAnswer): CollectionAnswer => {
    if (answerKey !== undefined) state.answers.set(answerKey, { at: now, answer });
    return answer;
  };
  const redirectUrl = options.redirects?.[info.identifier] ?? null;

  // the honeypot: a bot gets the answer a person gets, and nothing is stored
  if (typeof args['honeypot'] === 'string' && args['honeypot'] !== '') {
    return remember({ status: 'COLLECTED', collectionId: null, redirectUrl });
  }

  const needsCaptcha = info.fields.some((f) => f.informationCollector && CAPTCHA_DATATYPES.has(f.datatype)) || (options.captchaClasses ?? []).includes(info.identifier);
  const errors: MockFieldError[] = [];
  if (needsCaptcha) {
    const token = typeof args['captchaToken'] === 'string' ? args['captchaToken'] : '';
    const verify = options.verifyCaptcha ?? ((t: string) => t === 'test-captcha-pass');
    if (token === '' || !verify(token)) errors.push(fieldError('captcha', 'CAPTCHA', 'The captcha was not solved.'));
  }

  const { values, twice } = inputValues(args['fields']);
  if (twice !== undefined) errors.push(fieldError(twice, 'INVALID_VALUE', `The field ${twice} is given twice.`));
  for (const identifier of values.keys()) {
    const field = info.fields.find((f) => f.identifier === identifier);
    if (!field) errors.push(fieldError(identifier, 'UNKNOWN_FIELD', `The class ${info.identifier} has no field ${identifier}.`));
    else if (!field.informationCollector) errors.push(fieldError(identifier, 'NOT_COLLECTOR', `The field ${identifier} collects no information.`));
  }
  for (const field of collectors) {
    if (CAPTCHA_DATATYPES.has(field.datatype)) continue;
    const error = validateCollectedValue(field, values.get(field.identifier));
    if (error) errors.push(error);
  }
  if (errors.length > 0) {
    throw new MockApiError('BAD_USER_INPUT', `The form has ${errors.length} invalid field${errors.length === 1 ? '' : 's'}.`, { fieldErrors: errors });
  }

  const stored: Record<string, string> = {};
  for (const field of collectors) {
    if (CAPTCHA_DATATYPES.has(field.datatype)) continue;
    stored[field.identifier] = values.get(field.identifier) ?? '';
  }
  const userData = perClass(options.userData, info.identifier, 'multiple');
  const time = ctx.now.toISOString();
  // an anonymous caller without a session has no identity to be unique by: unique and overwrite act as multiple
  const existing = !ctx.user.anonymous && userData !== 'multiple' ? state.collections.find((c) => c.contentId === contentId && c.creator === caller) : undefined;
  if (existing && userData === 'unique') {
    throw new MockApiError('BAD_USER_INPUT', 'You have sent this form already.', { reason: 'already_collected' });
  }
  if (existing) {
    existing.values = stored;
    existing.modified = time;
    return remember({ status: 'UPDATED', collectionId: existing.id, redirectUrl });
  }
  const collection: MockCollection = {
    id: state.nextId++,
    contentId,
    classIdentifier: info.identifier,
    creator: caller,
    userId: ctx.user.id,
    values: stored,
    created: time,
    modified: time,
  };
  state.collections.push(collection);
  return remember({ status: 'COLLECTED', collectionId: ctx.user.anonymous ? null : collection.id, redirectUrl });
}

/**
 * Stores a submission of the contract's forms.submit (src/forms.ts) in the same list as submitCollection, under the
 * user data handling: `unique` with an earlier submission of the same signed-in user answers undefined (nothing
 * stored), `overwrite` replaces its values. An anonymous caller has no identity to be unique by.
 */
export function storeSubmission(
  ctx: MockContext,
  contentId: number,
  classIdentifier: string,
  values: Record<string, string>,
  handling: MockCollectionUserData,
): MockCollection | undefined {
  const state = stateOf(ctx.store);
  const caller = callerOf(ctx);
  const time = ctx.now.toISOString();
  const existing = !ctx.user.anonymous && handling !== 'multiple' ? state.collections.find((c) => c.contentId === contentId && c.creator === caller) : undefined;
  if (existing && handling === 'unique') return undefined;
  if (existing) {
    existing.values = { ...values };
    existing.modified = time;
    return { ...existing, values: { ...existing.values } };
  }
  const collection: MockCollection = { id: state.nextId++, contentId, classIdentifier, creator: caller, userId: ctx.user.id, values: { ...values }, created: time, modified: time };
  state.collections.push(collection);
  return { ...collection, values: { ...collection.values } };
}

/** The user data handling of a class (collect.ini CollectionUserData, or the setting per class). */
export function userDataOf(options: MockCollectionOptions, classIdentifier: string): MockCollectionUserData {
  return perClass(options.userData, classIdentifier, 'multiple');
}

/** Whether anonymous users may submit a form of the class (collect.ini CollectAnonymousData). */
export function anonymousAllowed(options: MockCollectionOptions, classIdentifier: string): boolean {
  return perClass(options.anonymous, classIdentifier, true);
}

/** The resolver of submitCollection with the given settings. */
export function collectionResolvers(options: MockCollectionOptions = {}): Record<string, GraphQLFieldResolver<unknown, MockContext, Record<string, unknown>>> {
  return {
    submitCollection: (_source, args, ctx) => {
      // a public read key never writes, and a key needs graphql:write (checked before the resolver for others)
      if (ctx.key?.public) throw new MockApiError('FORBIDDEN', 'The API key needs the scope graphql:write for mutations.');
      return collect(ctx, args, options);
    },
  };
}
