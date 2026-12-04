/**
 * The mock server: Exponential's GraphQL end points (/api/graphql and /api/graphql/subscribe) over the site in
 * memory, as a fetch (no network) and as an HTTP server, with the headers, status codes and error codes of the kernel.
 *
 *   const mock = createMockServer({ site: mockSite().folder({ name: 'News' }) });
 *   const client = createClient({ url: 'https://www.example.com', fetch: mock.fetch });
 */

import {
  GraphQLError,
  Kind,
  buildSchema,
  execute,
  getArgumentValues,
  getOperationAST,
  getVariableValues,
  isScalarType,
  parse,
  validate,
  type DocumentNode,
  type ExecutionResult,
  type FragmentDefinitionNode,
  type GraphQLSchema,
  type OperationDefinitionNode,
} from 'graphql';
import { classesFromSummary, mergeClasses, type ClassInfo } from './classes.js';
import { TagCollector, canRead, readsSection, type MockContext, type ResolvedSiteaccess, type ResolverSettings } from './context.js';
import { DEFAULT_SCHEMA } from './default-schema.js';
import { MockApiError, type ErrorEntry } from './errors.js';
import { Journal, KERNEL_KINDS, seqOf, sseId, webhookRequest, type DeliverOptions, type EventInput, type WebhookDelivery, type WebhookHandler } from './journal.js';
import { introspectionField, makeWalk, queryComplexity, queryDepth, rootType } from './limits.js';
import { attachResolvers, type MockResolvers } from './resolvers.js';
import { SiteBuilder, mockSite } from './site.js';
import { MockStore } from './store.js';
import type { MockEvent, MockKey, MockSiteData, MockSiteaccess, MockUser } from './types.js';
import { clone, isRecord, randomHex, sha256Hex } from './util.js';

export interface MockLimits {
  /** MaxDepth (12). */
  maxDepth?: number;
  /** MaxComplexity (1000). */
  maxComplexity?: number;
  /** DefaultListLimit (25). */
  defaultListLimit?: number;
  /** MaxListLimit (100). */
  maxListLimit?: number;
  /** MaxQueryLength in bytes (100 000). */
  maxQueryLength?: number;
}

export interface MockRateLimits {
  /** Requests of a signed-in user or key per window (600). */
  limit?: number;
  /** Requests of an anonymous address per window (120). */
  anonymous?: number;
  /** Requests of a public read key per window (3000). */
  publicKey?: number;
  /** The window in seconds (60). */
  windowSeconds?: number;
}

export interface MockServerOptions {
  /** The schema (SDL) of the site: default the compact schema of the package (schema/default.graphql). */
  schema?: string;
  /** A summary of the classes (`contentClasses` or `exp:graphql:schema --format=summary`) for exact attribute names. */
  classes?: unknown;
  /** The content: site data, or a mockSite() builder (default: an empty site, its root folder only). */
  site?: MockSiteData | SiteBuilder;
  /** The siteaccesses (default: one, site, with the site's first language and the root node 2). */
  siteaccesses?: MockSiteaccess[];
  /** API keys and OAuth tokens the mock accepts. */
  keys?: MockKey[];
  /** The scheme and host of addresses in answers (default https://www.example.com). */
  baseUrl?: string;
  /** Who may read the schema (Introspection): signed-in (default), enabled or disabled. */
  introspection?: 'signed-in' | 'enabled' | 'disabled';
  /** Mutations are on (MutationsEnabled, default true). */
  mutations?: boolean;
  /** Anonymous requests may send mutations (AnonymousMutations, default false). */
  anonymousMutations?: boolean;
  /** Anonymous requests may subscribe (AnonymousSubscriptions, default false). */
  anonymousSubscriptions?: boolean;
  /** Persisted queries: name => query text; each is also stored under its SHA-256. */
  persistedQueries?: Record<string, string>;
  /** Persisted queries are on (default true; false answers PERSISTED_QUERY_NOT_SUPPORTED). */
  persistedQueriesEnabled?: boolean;
  /** Who may store an automatic persisted query (AutomaticPersistedQueries): signed-in (default), enabled, disabled. */
  automaticPersistedQueries?: 'signed-in' | 'enabled' | 'disabled';
  /** Only persisted queries (PersistedQueriesOnly): disabled (default), anonymous or enabled. */
  persistedQueriesOnly?: 'disabled' | 'anonymous' | 'enabled';
  limits?: MockLimits;
  /** Rate limits (false: none, and no X-RateLimit headers). */
  rateLimit?: MockRateLimits | false;
  /** Send X-Exponential-Cache-Tags (CacheTags, default true). */
  cacheTags?: boolean;
  /** Image aliases: name => largest width (added to the defaults). */
  imageAliases?: Record<string, number>;
  /** The aliases of variations without aliases (ImageAliasList, default small, medium, large). */
  imageAliasList?: string[];
  /** The search engine: eZSearchEngine (default: needs a text, no facets) or eZSolr (filters alone, facets). */
  searchEngine?: 'eZSearchEngine' | 'eZSolr';
  /** The schema hash (default: from the summary, else the SHA-256 of the SDL, 12 digits). */
  schemaHash?: string;
  /** The clock (default: the real time); tests of expiry pass their own. */
  now?: () => Date;
  /** The secret preview tokens are signed with (default: random per server). */
  previewSecret?: string;
  /** PreviewTokenTtl (3600) and MaxPreviewTokenTtl (86400), seconds. */
  previewTokenTtl?: number;
  maxPreviewTokenTtl?: number;
  /** UploadFromUrlHostList[] (default empty: uploadFromUrl is off). */
  uploadFromUrlHosts?: string[];
  /** Users may read tags (tags/read, default true). */
  tagsRead?: boolean;
  /** A workflow on publishing: return PENDING or CANCELLED to hold or cancel a change. */
  workflow?: ResolverSettings['workflow'];
  /** Resolvers of yours, by type and field (root fields of extensions, overrides). */
  resolvers?: MockResolvers;
  /** Seconds between SSE heartbeats (SubscriptionHeartbeat, default 15; 0: none). */
  heartbeatSeconds?: number;
  /** Seconds a stream stays open (SubscriptionMaxDuration, default 0: until closed). */
  subscriptionMaxDuration?: number;
}

/** A request the mock received, with its answer, for assertions. */
export interface MockRequestRecord {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  /** The raw body (a multipart body: its operations field). */
  body: string;
  query: string | undefined;
  variables: Record<string, unknown> | undefined;
  operationName: string | undefined;
  /** The persisted query id or hash it named. */
  persistedId: string | undefined;
  status: number;
  responseHeaders: Record<string, string>;
  /** The answer, parsed (undefined for a stream or a network error). */
  response: unknown;
  /** The cache tags of the answer. */
  cacheTags: string[];
  /** The fault that answered instead of the API, if any. */
  fault: string | undefined;
  user: { id: number; signedInBy: string } | undefined;
  siteaccess: string | undefined;
}

/** What a request may be matched by in the assertions: every given property must hold. */
export interface RequestMatch {
  operationName?: string;
  /** A part of the query text, or a pattern. */
  query?: string | RegExp;
  /** Variables the request had (a part of them: each given key must be equal). */
  variables?: Record<string, unknown>;
  path?: string;
  method?: string;
  status?: number;
  persistedId?: string;
}

export interface FaultOptions {
  /** How many requests the fault answers (default 1; Infinity: until cleared). */
  times?: number;
  /** Which end point: graphql, subscribe or any (default any). */
  endpoint?: 'graphql' | 'subscribe' | 'any';
  /** Only requests this function accepts. */
  match?: (request: Request) => boolean;
}

type Fault =
  | { kind: 'status'; status: number; body: string; headers: Record<string, string> }
  | { kind: 'rate-limit'; retryAfter: number }
  | { kind: 'shield' }
  | { kind: 'network' }
  | { kind: 'delay'; ms: number };

interface PendingFault {
  fault: Fault;
  left: number;
  endpoint: 'graphql' | 'subscribe' | 'any';
  match: ((request: Request) => boolean) | undefined;
}

interface Identity {
  user: MockUser;
  signedInBy: MockContext['signedInBy'];
  key: MockKey | undefined;
}

interface GraphQLParams {
  query: string | undefined;
  variables: Record<string, unknown> | undefined;
  operationName: string | undefined;
  id: string | undefined;
  extensions: Record<string, unknown> | undefined;
}

const DEFAULT_ALIASES: Record<string, number> = {
  reference: 600, small: 100, medium: 200, large: 1066, rss: 88, gallery: 800,
  i160: 160, i320: 320, i480: 480, i640: 640, i768: 768, i960: 960, i1024: 1024, i1200: 1200, i1440: 1440, i1600: 1600, i1920: 1920,
};

const JSON_TYPE = 'application/json; charset=UTF-8';

function lowerHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function matches(record: MockRequestRecord, match: RequestMatch): boolean {
  if (match.operationName !== undefined && record.operationName !== match.operationName) return false;
  if (match.path !== undefined && record.path !== match.path) return false;
  if (match.method !== undefined && record.method !== match.method.toUpperCase()) return false;
  if (match.status !== undefined && record.status !== match.status) return false;
  if (match.persistedId !== undefined && record.persistedId !== match.persistedId) return false;
  if (match.query !== undefined) {
    const text = record.query ?? '';
    if (typeof match.query === 'string' ? !text.includes(match.query) : !match.query.test(text)) return false;
  }
  if (match.variables !== undefined) {
    for (const [key, value] of Object.entries(match.variables)) {
      if (JSON.stringify(record.variables?.[key]) !== JSON.stringify(value)) return false;
    }
  }
  return true;
}

function describe(match: RequestMatch): string {
  return JSON.stringify(match, (_k, v: unknown) => (v instanceof RegExp ? String(v) : v));
}

/** An open subscription stream. */
interface Stream {
  close(complete: boolean): void;
}

export class MockServer {
  /** The executable schema the mock answers with. */
  readonly schema: GraphQLSchema;
  readonly schemaHash: string;
  /** The classes of the schema (from the summary, or read from the schema). */
  readonly classes: ClassInfo[];
  /** Every request, in order (cleared by reset()). */
  readonly requests: MockRequestRecord[] = [];
  /** The site in memory: inspect or change it in a test. */
  store: MockStore;
  private readonly options: MockServerOptions;
  private readonly initial: MockSiteData;
  private readonly siteaccesses: MockSiteaccess[];
  private readonly settings: ResolverSettings;
  private readonly journal: Journal;
  private readonly keys: MockKey[];
  private readonly persisted = new Map<string, string>();
  private readonly apq = new Map<string, string>();
  private readonly rate = new Map<string, { count: number; resetAt: number }>();
  private faultQueue: PendingFault[] = [];
  private readonly streams = new Set<Stream>();
  private readonly delivered = new Map<unknown, number>();
  private readonly now: () => Date;

  constructor(options: MockServerOptions = {}) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    const sdl = options.schema ?? DEFAULT_SCHEMA;
    this.schema = buildSchema(sdl);
    const summary = options.classes === undefined ? undefined : classesFromSummary(options.classes);
    this.classes = mergeClasses(this.schema, summary?.classes);
    this.schemaHash = options.schemaHash ?? summary?.schemaHash ?? sha256Hex(sdl).slice(0, 12);
    const upload = this.schema.getType('Upload');
    if (isScalarType(upload)) {
      upload.parseValue = (value: unknown) => {
        if (typeof Blob !== 'undefined' && value instanceof Blob) return value;
        throw new GraphQLError('Upload takes only a file of a multipart request.');
      };
      upload.parseLiteral = () => {
        throw new GraphQLError('Upload takes only a file of a multipart request, as a variable.');
      };
    }
    attachResolvers(this.schema, this.classes, options.resolvers);
    const site = options.site instanceof SiteBuilder ? options.site.build() : (options.site ?? mockSite().build());
    this.initial = clone(site);
    this.store = new MockStore(clone(site), this.classes);
    const languages = this.store.data.languages.map((l) => l.code);
    this.siteaccesses = options.siteaccesses ?? [{ name: 'site', languages: languages.slice(0, 1), rootNodeId: 2 }];
    if (this.siteaccesses.length === 0) throw new TypeError('createMockServer needs at least one siteaccess');
    const aliases = { ...DEFAULT_ALIASES, ...(options.imageAliases ?? {}) };
    this.settings = {
      imageAliases: aliases,
      defaultImageAliases: options.imageAliasList ?? ['small', 'medium', 'large'],
      defaultListLimit: options.limits?.defaultListLimit ?? 25,
      maxListLimit: options.limits?.maxListLimit ?? 100,
      searchEngine: options.searchEngine ?? 'eZSearchEngine',
      schemaHash: this.schemaHash,
      previewSecret: options.previewSecret ?? randomHex(16),
      previewTokenTtl: options.previewTokenTtl ?? 3600,
      maxPreviewTokenTtl: options.maxPreviewTokenTtl ?? 86_400,
      uploadFromUrlHosts: options.uploadFromUrlHosts ?? [],
      tagsRead: options.tagsRead ?? true,
      workflow: options.workflow,
    };
    this.journal = new Journal(this.now);
    this.keys = [...(options.keys ?? [])];
    for (const [name, query] of Object.entries(options.persistedQueries ?? {})) this.persist(query, name);
  }

  /** A fetch for createClient({ fetch }): the request never leaves the process. */
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    return this.handle(request);
  };

  /** Answers a Web Request (for frameworks that route requests themselves). */
  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    const endpoint = path.endsWith('/api/graphql/subscribe') ? 'subscribe' : path.endsWith('/api/graphql') ? 'graphql' : undefined;
    const record: MockRequestRecord = {
      method: request.method.toUpperCase(),
      url: request.url,
      path: url.pathname,
      headers: lowerHeaders(request.headers),
      body: '',
      query: undefined,
      variables: undefined,
      operationName: undefined,
      persistedId: undefined,
      status: 0,
      responseHeaders: {},
      response: undefined,
      cacheTags: [],
      fault: undefined,
      user: undefined,
      siteaccess: undefined,
    };
    this.requests.push(record);
    const fault = this.takeFault(request, endpoint ?? 'any');
    if (fault) {
      record.fault = fault.kind;
      if (fault.kind === 'network') throw new TypeError('fetch failed (a network error of @exponentialcms/mock)');
      if (fault.kind === 'delay') {
        await this.wait(fault.ms, request.signal);
      } else {
        return this.finish(record, this.faultResponse(fault));
      }
    }
    if (request.method === 'OPTIONS') {
      return this.finish(record, new Response(null, { status: 204, headers: { Allow: 'GET, POST, OPTIONS' } }));
    }
    if (!endpoint) {
      return this.finish(record, this.json(404, { error: 'not_found' }));
    }
    let params: GraphQLParams;
    try {
      params = await this.readParams(request, url, record);
    } catch (error) {
      const message = error instanceof MockApiError ? error.message : 'The request cannot be read.';
      return this.finish(record, this.json(400, { errors: [{ message, extensions: { code: 'BAD_USER_INPUT' } }] }));
    }
    record.query = params.query;
    record.variables = params.variables;
    // the operation's name from the document when the request does not name it (for findRequests)
    record.operationName = params.operationName ?? /(?:^|[\s}])(?:query|mutation|subscription)\s+([_A-Za-z][_0-9A-Za-z]*)/.exec(params.query?.replace(/#[^\n\r]*/g, ' ') ?? '')?.[1];
    record.persistedId = params.id ?? (isRecord(params.extensions?.['persistedQuery']) ? String(params.extensions['persistedQuery']['sha256Hash'] ?? '') : undefined);
    const siteaccess = this.siteaccessOf(request);
    record.siteaccess = siteaccess.name;
    const identity = this.identify(request, siteaccess);
    if (identity instanceof Response) return this.finish(record, identity);
    record.user = { id: identity.user.id, signedInBy: identity.signedInBy };
    const rate = this.countRate(request, identity);
    if (rate.limited) {
      return this.finish(
        record,
        this.json(429, { errors: [{ message: `Too many requests; try again in ${rate.reset} seconds.`, extensions: { code: 'RATE_LIMITED' } }] }, { ...rate.headers, 'Retry-After': String(rate.reset) }),
      );
    }
    if (!siteaccess.enabled) {
      return this.finish(record, this.json(404, { errors: [{ message: 'The GraphQL API is switched off in this siteaccess.', extensions: { code: 'DISABLED' } }] }, rate.headers));
    }
    if (endpoint === 'subscribe') {
      return this.finish(record, await this.subscribe(request, params, siteaccess, identity, rate.headers));
    }
    return this.finish(record, await this.graphql(request, params, siteaccess, identity, rate.headers));
  }

  // the parts of a request

  private async readParams(request: Request, url: URL, record: MockRequestRecord): Promise<GraphQLParams> {
    const fromStrings = (get: (name: string) => string | null): GraphQLParams => {
      const json = (name: string): Record<string, unknown> | undefined => {
        const text = get(name);
        if (text === null || text === '') return undefined;
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new MockApiError('BAD_USER_INPUT', `${name} is not a JSON object.`);
        }
        if (parsed === null) return undefined;
        if (!isRecord(parsed)) throw new MockApiError('BAD_USER_INPUT', `${name} is not a JSON object.`);
        return parsed;
      };
      return { query: get('query') ?? undefined, variables: json('variables'), operationName: get('operationName') ?? undefined, id: get('id') ?? undefined, extensions: json('extensions') };
    };
    if (request.method === 'GET' || request.method === 'HEAD') {
      record.body = '';
      return fromStrings((name) => url.searchParams.get(name));
    }
    if (request.method !== 'POST') throw new MockApiError('BAD_USER_INPUT', 'The end point takes GET and POST.');
    const type = (request.headers.get('content-type') ?? '').toLowerCase();
    if (type.startsWith('multipart/form-data')) {
      const form = await request.formData();
      const operations = form.get('operations');
      record.body = typeof operations === 'string' ? operations : '';
      let parsed: unknown;
      let map: unknown;
      try {
        parsed = JSON.parse(record.body);
        map = JSON.parse(String(form.get('map') ?? '{}'));
      } catch {
        throw new MockApiError('BAD_USER_INPUT', 'The multipart request has no JSON operations or map.');
      }
      if (!isRecord(parsed) || !isRecord(map)) throw new MockApiError('BAD_USER_INPUT', 'The multipart request has no JSON operations or map.');
      for (const [field, paths] of Object.entries(map)) {
        const file = form.get(field);
        if (!(file instanceof Blob) || !Array.isArray(paths)) continue;
        for (const path of paths) setPath(parsed, String(path), file);
      }
      return this.paramsOf(parsed);
    }
    const text = await request.text();
    record.body = text;
    if (type.startsWith('application/graphql')) {
      return { query: text, variables: undefined, operationName: undefined, id: undefined, extensions: undefined };
    }
    if (type.startsWith('application/x-www-form-urlencoded')) {
      const form = new URLSearchParams(text);
      return fromStrings((name) => form.get(name));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new MockApiError('BAD_USER_INPUT', 'The body is not a JSON object.');
    }
    if (!isRecord(parsed)) throw new MockApiError('BAD_USER_INPUT', 'The body is not a JSON object.');
    return this.paramsOf(parsed);
  }

  private paramsOf(body: Record<string, unknown>): GraphQLParams {
    const variables = body['variables'];
    if (variables !== undefined && variables !== null && !isRecord(variables)) throw new MockApiError('BAD_USER_INPUT', 'variables is not a JSON object.');
    const extensions = body['extensions'];
    return {
      query: typeof body['query'] === 'string' ? body['query'] : undefined,
      variables: isRecord(variables) ? variables : undefined,
      operationName: typeof body['operationName'] === 'string' ? body['operationName'] : undefined,
      id: typeof body['id'] === 'string' ? body['id'] : undefined,
      extensions: isRecord(extensions) ? extensions : undefined,
    };
  }

  private siteaccessOf(request: Request): ResolvedSiteaccess {
    const name = request.headers.get('x-siteaccess');
    const found = this.siteaccesses.find((s) => s.name === name) ?? this.siteaccesses[0];
    if (!found) throw new Error('no siteaccess');
    return {
      name: found.name,
      languages: found.languages ?? this.store.data.languages.slice(0, 1).map((l) => l.code),
      rootNodeId: found.rootNodeId ?? 2,
      baseUrl: (found.baseUrl ?? this.options.baseUrl ?? 'https://www.example.com').replace(/\/+$/, ''),
      enabled: found.enabled !== false,
      mutations: found.mutations ?? this.options.mutations ?? true,
    };
  }

  private anonymousUser(): MockUser {
    return this.store.data.users.find((u) => u.anonymous) ?? { id: 10, login: null, name: 'Anonymous User', anonymous: true, canWrite: false };
  }

  private identify(request: Request, siteaccess: ResolvedSiteaccess): Identity | Response {
    const header = request.headers.get('authorization');
    if (!header) return { user: this.anonymousUser(), signedInBy: 'anonymous', key: undefined };
    const token = /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim();
    const key = token ? this.keys.find((k) => k.key === token) : undefined;
    const refused = new Response('{"error":"invalid_token"}', {
      status: 401,
      headers: { 'Content-Type': JSON_TYPE, 'WWW-Authenticate': "OAuth realm='Exponential REST', error='invalid_token'" },
    });
    if (!key || (key.siteaccesses && !key.siteaccesses.includes(siteaccess.name))) return refused;
    const scopes = key.scopes ?? ['graphql:read'];
    if (!scopes.includes('graphql:read')) {
      return new Response('{"error":"insufficient_scope"}', {
        status: 403,
        headers: { 'Content-Type': JSON_TYPE, 'WWW-Authenticate': "OAuth realm='Exponential REST', error='insufficient_scope'" },
      });
    }
    const user = this.store.data.users.find((u) => u.id === (key.userId ?? 14)) ?? { id: key.userId ?? 14, login: 'admin', name: 'Administrator User' };
    return { user, signedInBy: key.key.startsWith('expk_') ? 'apikey' : 'token', key };
  }

  private countRate(request: Request, identity: Identity): { limited: boolean; reset: number; headers: Record<string, string> } {
    const options = this.options.rateLimit;
    if (options === false) return { limited: false, reset: 0, headers: {} };
    const window = (options?.windowSeconds ?? 60) * 1000;
    const limit = identity.key?.public ? (options?.publicKey ?? 3000) : identity.user.anonymous ? (options?.anonymous ?? 120) : (options?.limit ?? 600);
    if (limit === 0) return { limited: false, reset: 0, headers: {} };
    const who = identity.key ? `key:${identity.key.key}` : identity.user.anonymous ? `ip:${request.headers.get('x-forwarded-for') ?? 'local'}` : `user:${identity.user.id}`;
    const now = this.now().getTime();
    let entry = this.rate.get(who);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + window };
      this.rate.set(who, entry);
    }
    entry.count++;
    const reset = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    const headers = { 'X-RateLimit-Limit': String(limit), 'X-RateLimit-Remaining': String(Math.max(0, limit - entry.count)), 'X-RateLimit-Reset': String(reset) };
    return { limited: entry.count > limit, reset, headers };
  }

  private context(siteaccess: ResolvedSiteaccess, identity: Identity, requestId: string): MockContext {
    const mode = this.options.introspection ?? 'signed-in';
    return {
      store: this.store,
      settings: this.settings,
      siteaccess,
      user: identity.user,
      signedInBy: identity.signedInBy,
      key: identity.key,
      tags: new TagCollector(),
      requestId,
      now: this.now(),
      introspection: mode === 'enabled' || (mode === 'signed-in' && !identity.user.anonymous),
      emit: (event) => {
        this.journal.append(event);
      },
    };
  }

  // /api/graphql

  private async graphql(request: Request, params: GraphQLParams, siteaccess: ResolvedSiteaccess, identity: Identity, rateHeaders: Record<string, string>): Promise<Response> {
    const requestId = randomHex(8);
    const headers: Record<string, string> = { 'X-GraphQL-Schema': this.schemaHash, 'X-Request-Id': requestId, 'Cache-Control': 'private, no-store', ...rateHeaders };
    const answer = (errors: ErrorEntry[], data?: unknown, tags?: string[]): Response => {
      if (tags && this.options.cacheTags !== false) headers['X-Exponential-Cache-Tags'] = (tags.length > 500 ? ['ez-all'] : tags).join(' ');
      const body: Record<string, unknown> = {};
      if (errors.length > 0) body['errors'] = errors.map((e) => ({ ...e, extensions: { ...e.extensions, requestId } }));
      if (data !== undefined && data !== null) body['data'] = data;
      body['extensions'] = { requestId, schemaHash: this.schemaHash };
      return this.json(200, body, headers);
    };
    const refuse = (code: string, message: string, tags?: string[]): Response => answer([{ message, extensions: { code } }], undefined, tags);

    // persisted queries
    let query = params.query;
    let persisted = false;
    const apq = isRecord(params.extensions?.['persistedQuery']) ? params.extensions['persistedQuery'] : undefined;
    if ((params.id !== undefined || apq) && this.options.persistedQueriesEnabled === false) {
      return refuse('PERSISTED_QUERY_NOT_SUPPORTED', 'PersistedQueryNotSupported');
    }
    if (params.id !== undefined) {
      const stored = this.persisted.get(params.id) ?? this.apq.get(params.id);
      if (stored === undefined) return refuse('PERSISTED_QUERY_NOT_FOUND', 'PersistedQueryNotFound');
      query = stored;
      persisted = true;
    } else if (apq) {
      const hash = String(apq['sha256Hash'] ?? '').toLowerCase();
      if (query !== undefined) {
        if (sha256Hex(query) !== hash) return refuse('BAD_USER_INPUT', 'The SHA-256 of the query is not sha256Hash.');
        const mode = this.options.automaticPersistedQueries ?? 'signed-in';
        if (mode === 'enabled' || (mode === 'signed-in' && !identity.user.anonymous)) this.apq.set(hash, query);
        persisted = this.persisted.has(hash) || this.apq.has(hash);
      } else {
        const stored = this.persisted.get(hash) ?? this.apq.get(hash);
        if (stored === undefined) return refuse('PERSISTED_QUERY_NOT_FOUND', 'PersistedQueryNotFound');
        query = stored;
        persisted = true;
      }
    }
    if (query === undefined || query.trim() === '') return refuse('BAD_USER_INPUT', 'The request has no query.');
    const only = this.options.persistedQueriesOnly ?? 'disabled';
    if (!persisted && (only === 'enabled' || (only === 'anonymous' && identity.user.anonymous))) {
      return refuse('PERSISTED_QUERY_REQUIRED', 'Only persisted queries are accepted here.');
    }
    const maxLength = this.options.limits?.maxQueryLength ?? 100_000;
    if (new TextEncoder().encode(query).length > maxLength) return refuse('BAD_USER_INPUT', `The query is longer than ${maxLength} bytes.`);

    let document: DocumentNode;
    try {
      document = parse(query);
    } catch (error) {
      const e = error instanceof GraphQLError ? error : new GraphQLError(String(error));
      return answer([this.entry(e, 'PARSE')]);
    }
    const tags = ['ez-all'];
    const checked = this.check(document, params, identity);
    if (checked.errors) return answer(checked.errors, undefined, tags);
    const operation = checked.operation;
    if (operation.operation === 'subscription') {
      return refuse('BAD_USER_INPUT', 'Send a subscription to /api/graphql/subscribe.', tags);
    }
    const ctx = this.context(siteaccess, identity, requestId);
    if (operation.operation === 'mutation') {
      const refusal = this.mutationRefusal(request.method, siteaccess, identity);
      if (refusal) return refuse(refusal.code, refusal.message);
    }
    const result = (await execute({ schema: this.schema, document, variableValues: params.variables ?? {}, operationName: params.operationName ?? null, contextValue: ctx, rootValue: {} })) as ExecutionResult;
    const errors = (result.errors ?? []).map((e) => this.entry(e, undefined));
    if (operation.operation === 'mutation') return answer(errors, result.data);
    return answer(errors, result.data, ['ez-all', ...ctx.tags.list()]);
  }

  /** Validation, the operation, introspection, depth and complexity: the checks before a query runs. */
  private check(document: DocumentNode, params: GraphQLParams, identity: Identity): { errors: ErrorEntry[]; operation?: undefined } | { errors?: undefined; operation: OperationDefinitionNode } {
    const invalid = validate(this.schema, document);
    if (invalid.length > 0) return { errors: invalid.map((e) => this.entry(e, 'VALIDATION')) };
    const operation = getOperationAST(document, params.operationName ?? null);
    if (!operation) {
      const message = params.operationName ? `Unknown operation named "${params.operationName}".` : 'Must provide operation name if query contains multiple operations.';
      return { errors: [{ message, extensions: { code: 'BAD_USER_INPUT' } }] };
    }
    const fragments = document.definitions.filter((d): d is FragmentDefinitionNode => d.kind === Kind.FRAGMENT_DEFINITION);
    const walk = makeWalk(this.schema, fragments, params.variables ?? {}, this.settings.defaultListLimit, this.settings.maxListLimit);
    const mode = this.options.introspection ?? 'signed-in';
    const allowed = mode === 'enabled' || (mode === 'signed-in' && !identity.user.anonymous);
    const schemaField = introspectionField(walk, operation.selectionSet);
    if (schemaField && !allowed) {
      const location = schemaField.loc ? { line: schemaField.loc.startToken.line, column: schemaField.loc.startToken.column } : undefined;
      return { errors: [{ message: 'This request may not read the schema (introspection).', ...(location ? { locations: [location] } : {}), extensions: { code: 'INTROSPECTION_DISABLED' } }] };
    }
    const maxDepth = this.options.limits?.maxDepth ?? 12;
    const depth = queryDepth(walk, operation.selectionSet, -1);
    if (depth > maxDepth) return { errors: [{ message: `The query is ${depth} levels deep; at most ${maxDepth} are allowed.`, extensions: { code: 'DEPTH_LIMIT' } }] };
    const maxComplexity = this.options.limits?.maxComplexity ?? 1000;
    const complexity = queryComplexity(walk, operation.selectionSet, rootType(this.schema, operation));
    if (complexity > maxComplexity) {
      return { errors: [{ message: `The query has a complexity of ${complexity}; at most ${maxComplexity} is allowed.`, extensions: { code: 'COMPLEXITY_LIMIT' } }] };
    }
    return { operation };
  }

  private mutationRefusal(method: string, siteaccess: ResolvedSiteaccess, identity: Identity): { code: string; message: string } | undefined {
    if (!siteaccess.mutations || !this.schema.getMutationType()) return { code: 'DISABLED', message: 'Mutations are switched off in this siteaccess.' };
    if (method !== 'POST') return { code: 'FORBIDDEN', message: 'A mutation is sent with POST.' };
    if (identity.user.anonymous && !this.options.anonymousMutations) return { code: 'FORBIDDEN', message: 'Anonymous requests may not send mutations.' };
    if (identity.key && (!(identity.key.scopes ?? ['graphql:read']).includes('graphql:write') || identity.key.public)) {
      return { code: 'FORBIDDEN', message: 'The API key needs the scope graphql:write for mutations.' };
    }
    return undefined;
  }

  /** An error entry with the kernel's code. */
  private entry(error: GraphQLError, code: string | undefined): ErrorEntry {
    const original = error.originalError;
    let resolved = code;
    let message = error.message;
    if (!resolved) {
      if (original instanceof MockApiError) {
        resolved = original.code;
      } else if (original && !(original instanceof GraphQLError)) {
        resolved = 'INTERNAL';
        message = 'Internal server error';
      } else if (/^Variable "\$/.test(error.message)) {
        // a variable of the wrong type: the kernel answers VALIDATION (checked against a real site)
        resolved = 'VALIDATION';
      } else {
        resolved = 'INTERNAL';
      }
    }
    const out: ErrorEntry = { message, extensions: { code: resolved } };
    if (error.locations && error.locations.length > 0) out.locations = error.locations.map((l) => ({ line: l.line, column: l.column }));
    if (error.path && error.path.length > 0) out.path = [...error.path];
    return { message: out.message, ...(out.locations ? { locations: out.locations } : {}), ...(out.path ? { path: out.path } : {}), extensions: out.extensions };
  }

  // /api/graphql/subscribe

  private async subscribe(request: Request, params: GraphQLParams, siteaccess: ResolvedSiteaccess, identity: Identity, rateHeaders: Record<string, string>): Promise<Response> {
    const fail = (status: number, code: string, message: string, more: Partial<ErrorEntry> = {}): Response =>
      this.json(status, { errors: [{ message, ...more, extensions: { code } }] }, rateHeaders);
    if (identity.user.anonymous && !this.options.anonymousSubscriptions) return fail(403, 'FORBIDDEN', 'Anonymous requests may not subscribe.');
    if (!params.query) return fail(400, 'BAD_USER_INPUT', 'The request has no query.');
    let document: DocumentNode;
    try {
      document = parse(params.query);
    } catch (error) {
      const e = error instanceof GraphQLError ? error : new GraphQLError(String(error));
      return this.json(400, { errors: [this.entry(e, 'PARSE')] }, rateHeaders);
    }
    const checked = this.check(document, params, identity);
    if (checked.errors) return this.json(400, { errors: checked.errors }, rateHeaders);
    const operation = checked.operation;
    const encoder = new TextEncoder();
    const heartbeat = (this.options.heartbeatSeconds ?? 15) * 1000;
    const maxDuration = (this.options.subscriptionMaxDuration ?? 0) * 1000;
    const headers = { 'Content-Type': 'text/event-stream; charset=UTF-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no', 'X-GraphQL-Schema': this.schemaHash, ...rateHeaders };

    if (operation.operation !== 'subscription') {
      // a query or mutation sent here is answered as one next and a complete
      if (operation.operation === 'mutation') {
        const refusal = this.mutationRefusal('POST', siteaccess, identity);
        if (refusal) return fail(403, refusal.code, refusal.message);
      }
      const ctx = this.context(siteaccess, identity, randomHex(8));
      const result = (await execute({ schema: this.schema, document, variableValues: params.variables ?? {}, operationName: params.operationName ?? null, contextValue: ctx, rootValue: {} })) as ExecutionResult;
      const payload: Record<string, unknown> = {};
      if (result.errors?.length) payload['errors'] = result.errors.map((e) => this.entry(e, undefined));
      if (result.data) payload['data'] = result.data;
      const text = `: subscribed\n\nevent: next\ndata: ${JSON.stringify(payload)}\n\nevent: complete\ndata: \n\n`;
      return new Response(encoder.encode(text), { status: 200, headers });
    }

    const fieldNode = operation.selectionSet.selections.length === 1 ? operation.selectionSet.selections[0] : undefined;
    const subscriptionType = this.schema.getSubscriptionType();
    if (!fieldNode || fieldNode.kind !== Kind.FIELD || !subscriptionType) {
      return fail(400, 'BAD_USER_INPUT', 'A subscription asks for exactly one field.');
    }
    const fieldDef = subscriptionType.getFields()[fieldNode.name.value];
    const coerced = getVariableValues(this.schema, operation.variableDefinitions ?? [], params.variables ?? {});
    if (coerced.errors || !fieldDef) return fail(400, 'BAD_USER_INPUT', coerced.errors?.[0]?.message ?? 'Unknown subscription field.');
    let args: Record<string, unknown>;
    try {
      args = getArgumentValues(fieldDef, fieldNode, coerced.coerced);
    } catch (error) {
      return fail(400, 'BAD_USER_INPUT', error instanceof Error ? error.message : String(error));
    }
    const kinds = this.kindsOf(fieldNode.name.value, args);
    const accepts = (event: MockEvent): boolean => this.subscriberHears(event, kinds, args, siteaccess, identity);
    const lastSeq = seqOf(request.headers.get('last-event-id'));
    const run = async (event: MockEvent): Promise<string> => {
      const ctx = this.context(siteaccess, identity, randomHex(8));
      const result = (await execute({ schema: this.schema, document, variableValues: coerced.coerced, operationName: params.operationName ?? null, contextValue: ctx, rootValue: { __event: event } })) as ExecutionResult;
      const payload: Record<string, unknown> = {};
      if (result.errors?.length) payload['errors'] = result.errors.map((e) => this.entry(e, undefined));
      payload['data'] = result.data ?? null;
      return `event: next\nid: ${sseId(event)}\ndata: ${JSON.stringify(payload)}\n\n`;
    };
    let stop: () => void = () => undefined;
    const streams = this.streams;
    const journal = this.journal;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        let open = true;
        let queue = Promise.resolve();
        const timers: ReturnType<typeof setTimeout>[] = [];
        const send = (text: string): void => {
          if (!open) return;
          try {
            controller.enqueue(encoder.encode(text));
          } catch {
            close(false);
          }
        };
        const unlisten = journal.listen((event) => {
          if (!accepts(event)) return;
          queue = queue.then(async () => send(await run(event)));
        });
        const close = (complete: boolean): void => {
          if (!open) return;
          void queue.then(() => {
            if (complete) send('event: complete\ndata: \n\n');
            open = false;
            unlisten();
            for (const timer of timers) clearTimeout(timer);
            streams.delete(stream);
            try {
              controller.close();
            } catch {
              // already closed by the reader
            }
          });
        };
        const stream: Stream = { close };
        streams.add(stream);
        stop = () => {
          open = false;
          unlisten();
          for (const timer of timers) clearTimeout(timer);
          streams.delete(stream);
        };
        send(': subscribed\n\n');
        if (lastSeq !== undefined) {
          for (const event of journal.after(lastSeq)) {
            if (accepts(event)) queue = queue.then(async () => send(await run(event)));
          }
        }
        if (heartbeat > 0) {
          const beat = (): void => {
            send(': heartbeat\n\n');
            if (open) {
              const t = setTimeout(beat, heartbeat);
              (t as { unref?: () => void }).unref?.();
              timers.push(t);
            }
          };
          const t = setTimeout(beat, heartbeat);
          (t as { unref?: () => void }).unref?.();
          timers.push(t);
        }
        if (maxDuration > 0) {
          const t = setTimeout(() => close(false), maxDuration);
          (t as { unref?: () => void }).unref?.();
          timers.push(t);
        }
      },
      cancel() {
        stop();
      },
    });
    request.signal.addEventListener('abort', () => stop(), { once: true });
    return new Response(body, { status: 200, headers });
  }

  private kindsOf(field: string, args: Record<string, unknown>): Set<string> {
    switch (field) {
      case 'contentPublished':
        return new Set(['publish', 'update']);
      case 'contentUpdated':
        return new Set(['update']);
      case 'contentDeleted':
        return new Set(['trash', 'delete']);
      case 'contentMoved':
        return new Set(['move']);
      case 'contentHidden':
        return new Set(['hide', 'reveal']);
      default: {
        const named = Array.isArray(args['events']) ? args['events'].map(String) : undefined;
        return new Set(named ?? KERNEL_KINDS.filter((k) => k !== 'clear'));
      }
    }
  }

  /** Whether a subscriber gets an event: its kind and filters, and the right to read the content now. */
  private subscriberHears(event: MockEvent, kinds: Set<string>, args: Record<string, unknown>, siteaccess: ResolvedSiteaccess, identity: Identity): boolean {
    if (!kinds.has(event.event) && !kinds.has(event.event.replace(/\./g, '_'))) return false;
    const classes = Array.isArray(args['classes']) ? args['classes'].map(String) : undefined;
    if (classes && (event.classIdentifier === null || !classes.includes(event.classIdentifier))) return false;
    const parentId = typeof args['parentId'] === 'number' ? args['parentId'] : undefined;
    if (parentId !== undefined && !event.parentNodeIds.includes(parentId) && event.newParentNodeId !== parentId) return false;
    const subtreeId = typeof args['subtreeId'] === 'number' ? args['subtreeId'] : undefined;
    if (subtreeId !== undefined) {
      const places = [...event.nodeIds, ...event.parentNodeIds];
      if (!places.some((id) => id === subtreeId || (this.store.node(id) !== undefined && this.store.isBelow(id, subtreeId)))) return false;
    }
    if (event.objectId === null) return true;
    const ctx = this.context(siteaccess, identity, '');
    const object = this.store.object(event.objectId);
    if (!object || object.trash) return event.sectionId === null || readsSection(ctx, event.sectionId);
    const node = this.store.mainNode(object.id);
    return canRead(ctx, object, node);
  }

  // answers

  private json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': JSON_TYPE, ...headers } });
  }

  private async finish(record: MockRequestRecord, response: Response): Promise<Response> {
    record.status = response.status;
    record.responseHeaders = lowerHeaders(response.headers);
    record.cacheTags = (response.headers.get('x-exponential-cache-tags') ?? '').split(' ').filter((t) => t !== '');
    if ((response.headers.get('content-type') ?? '').startsWith('application/json')) {
      try {
        record.response = JSON.parse(await response.clone().text());
      } catch {
        record.response = undefined;
      }
    }
    return response;
  }

  private wait(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const timer = Number.isFinite(ms) ? setTimeout(done, ms) : undefined;
      function done(): void {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }
      function onAbort(): void {
        if (timer !== undefined) clearTimeout(timer);
        reject(signal.reason);
      }
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private takeFault(request: Request, endpoint: 'graphql' | 'subscribe' | 'any'): Fault | undefined {
    for (const pending of this.faultQueue) {
      if (pending.left <= 0) continue;
      if (pending.endpoint !== 'any' && pending.endpoint !== endpoint) continue;
      if (pending.match && !pending.match(request)) continue;
      pending.left--;
      this.faultQueue = this.faultQueue.filter((p) => p.left > 0);
      return pending.fault;
    }
    return undefined;
  }

  private faultResponse(fault: Fault): Response {
    switch (fault.kind) {
      case 'rate-limit':
        return this.json(429, { errors: [{ message: `Too many requests; try again in ${fault.retryAfter} seconds.`, extensions: { code: 'RATE_LIMITED' } }] }, { 'Retry-After': String(fault.retryAfter) });
      case 'shield':
        return new Response('<!doctype html><title>One moment</title><p>Checking your browser.</p>', {
          status: 429,
          headers: { 'Content-Type': 'text/html; charset=UTF-8', 'Request-Shield-Challenge': 'js', 'Cache-Control': 'no-store' },
        });
      case 'status':
        return new Response(fault.body, { status: fault.status, headers: { 'Content-Type': fault.body.startsWith('{') ? JSON_TYPE : 'text/plain; charset=UTF-8', ...fault.headers } });
      default:
        return this.json(500, { error: 'fault' });
    }
  }

  private addFault(fault: Fault, options: FaultOptions = {}): this {
    this.faultQueue.push({ fault, left: options.times ?? 1, endpoint: options.endpoint ?? 'any', match: options.match });
    return this;
  }

  /**
   * Faults for testing a client's retries and error handling, each for the next `times` requests (default 1):
   *
   *   mock.faults.serverError({ status: 503, times: 2 });  // two 503s, then the real answer
   *   mock.faults.rateLimit({ retryAfter: 1 });            // 429 RATE_LIMITED with Retry-After: 1
   *   mock.faults.timeout();                               // no answer until the request is aborted
   */
  readonly faults = {
    /** An HTTP error (default 503) with an optional body and headers. */
    serverError: (options: FaultOptions & { status?: number; body?: string; headers?: Record<string, string> } = {}): this =>
      this.addFault({ kind: 'status', status: options.status ?? 503, body: options.body ?? 'Service Unavailable', headers: options.headers ?? {} }, options),
    /** Any answer of yours (a 200 that is not JSON, a 404 page). */
    respond: (status: number, body: string, options: FaultOptions & { headers?: Record<string, string> } = {}): this =>
      this.addFault({ kind: 'status', status, body, headers: options.headers ?? {} }, options),
    /** 429 RATE_LIMITED with Retry-After (seconds, default 1). */
    rateLimit: (options: FaultOptions & { retryAfter?: number } = {}): this => this.addFault({ kind: 'rate-limit', retryAfter: options.retryAfter ?? 1 }, options),
    /** The request shield's challenge: 429 with the header Request-Shield-Challenge and an HTML page. */
    shieldChallenge: (options: FaultOptions = {}): this => this.addFault({ kind: 'shield' }, options),
    /** A network error: the fetch rejects (the HTTP server drops the connection). */
    networkError: (options: FaultOptions = {}): this => this.addFault({ kind: 'network' }, options),
    /** No answer until the request is aborted (a client's timeout), or for `ms` milliseconds before the real answer. */
    timeout: (options: FaultOptions & { ms?: number } = {}): this => this.addFault({ kind: 'delay', ms: options.ms ?? Number.POSITIVE_INFINITY }, options),
    /** The real answer, `ms` milliseconds late. */
    delay: (ms: number, options: FaultOptions = {}): this => this.addFault({ kind: 'delay', ms }, options),
    /** Drops every fault not used yet. */
    clear: (): void => {
      this.faultQueue = [];
    },
    /** How many faulted answers are still waiting. */
    pending: (): number => this.faultQueue.reduce((n, p) => n + (Number.isFinite(p.left) ? p.left : 1), 0),
  };

  // events and webhooks

  /** The events of the journal, in order (optionally only those of these kinds). */
  events(kinds?: string[]): MockEvent[] {
    const all = this.journal.events();
    return kinds ? all.filter((e) => kinds.includes(e.event)) : all;
  }

  /** Adds an event to the journal: a cache clear (`{ event: 'clear', data: { scope: 'content' } }`) or a package's kind. */
  emitEvent(input: EventInput): MockEvent {
    return this.journal.append(input);
  }

  /**
   * Webhooks, signed exactly as the kernel signs them (HMAC-SHA-256 over `<timestamp>.<body>`), sent to a URL or to a
   * route handler of your app:
   *
   *   await mock.webhooks.deliver(app.handleRevalidate, { secret: 'test-secret' });
   */
  readonly webhooks = {
    /** Sends the events not yet sent to this target (or `events`), one request each; returns what came back. */
    deliver: async (target: string | WebhookHandler, options: DeliverOptions): Promise<WebhookDelivery[]> => {
      const kinds = new Set(options.kinds ?? KERNEL_KINDS.filter((k) => k !== 'clear'));
      const from = this.delivered.get(target) ?? 0;
      const events = options.events ?? this.journal.after(from).filter((e) => kinds.has(e.event));
      if (!options.events) this.delivered.set(target, this.journal.position);
      const out: WebhookDelivery[] = [];
      for (const event of events) out.push(await this.deliverOne(target, event, options));
      return out;
    },
    /** A test event (ping), as `exp:graphql:webhooks --test` sends it. */
    ping: async (target: string | WebhookHandler, options: DeliverOptions): Promise<WebhookDelivery> => {
      const now = this.now();
      const event: MockEvent = {
        id: `${now.getTime()}000-${randomHex(4)}`, event: 'ping', time: now.toISOString(), objectId: null, remoteId: null, version: null, classIdentifier: null,
        name: null, language: null, languages: [], nodeIds: [], mainNodeId: null, parentNodeIds: [], oldParentNodeId: null, newParentNodeId: null,
        mutation: null, migration: null, objectIds: [], data: {}, seq: 0, sectionId: null,
      };
      return this.deliverOne(target, event, options);
    },
    /** The signed request of an event, without sending it (for a handler you call yourself). */
    request: async (event: MockEvent, options: DeliverOptions & { url?: string }): Promise<Request> =>
      (await webhookRequest(event, options.url ?? 'https://app.example.com/api/exponential/webhook', options, this.now())).request,
  };

  private async deliverOne(target: string | WebhookHandler, event: MockEvent, options: DeliverOptions): Promise<WebhookDelivery> {
    const url = typeof target === 'string' ? target : 'https://app.example.com/api/exponential/webhook';
    const made = await webhookRequest(event, url, options, this.now());
    let response: unknown;
    if (typeof target === 'string') {
      const fetchImpl = options.fetch ?? globalThis.fetch;
      response = await fetchImpl(url, { method: 'POST', headers: made.headers, body: made.body, redirect: 'manual' });
    } else {
      response = await target(made.request);
    }
    const answered = response instanceof Response ? response : undefined;
    const status = answered ? answered.status : 200;
    return {
      eventId: event.id,
      event: event.event,
      deliveryId: made.delivery,
      status,
      ok: status >= 200 && status < 300,
      body: answered ? await answered.text() : undefined,
      request: { url, headers: made.headers, body: made.body },
    };
  }

  /** Ends every open subscription stream (complete: send `complete`; otherwise the client reconnects). */
  closeSubscriptions(options: { complete?: boolean } = {}): void {
    for (const stream of [...this.streams]) stream.close(options.complete ?? false);
  }

  /** How many subscription streams are open. */
  get openSubscriptions(): number {
    return this.streams.size;
  }

  // persisted queries and keys

  /** Stores a persisted query (under its SHA-256 and, given one, a name); returns the SHA-256. */
  persist(query: string, name?: string): string {
    const hash = sha256Hex(query);
    this.persisted.set(hash, query);
    if (name !== undefined) this.persisted.set(name, query);
    return hash;
  }

  /** Accepts one more API key or token. */
  addKey(key: MockKey): void {
    this.keys.push(key);
  }

  // test helpers

  /** The last request (undefined before the first). */
  get lastRequest(): MockRequestRecord | undefined {
    return this.requests[this.requests.length - 1];
  }

  /** The requests that match. */
  findRequests(match: RequestMatch = {}): MockRequestRecord[] {
    return this.requests.filter((r) => matches(r, match));
  }

  /** Throws unless requests match (exactly `times` of them, when given; else at least one). */
  assertRequested(match: RequestMatch, times?: number): MockRequestRecord[] {
    const found = this.findRequests(match);
    if (times === undefined ? found.length === 0 : found.length !== times) {
      throw new Error(`Expected ${times ?? 'at least 1'} request(s) matching ${describe(match)}, got ${found.length} of ${this.requests.length}`);
    }
    return found;
  }

  /** Throws when a request matches. */
  assertNotRequested(match: RequestMatch): void {
    const found = this.findRequests(match);
    if (found.length > 0) throw new Error(`Expected no request matching ${describe(match)}, got ${found.length}`);
  }

  /** Throws unless the journal has events with these properties, in this order (others may lie between them). */
  assertEvents(expected: Partial<MockEvent>[]): void {
    let at = 0;
    const events = this.journal.events();
    for (const want of expected) {
      while (at < events.length && !Object.entries(want).every(([k, v]) => JSON.stringify((events[at] as unknown as Record<string, unknown>)[k]) === JSON.stringify(v))) at++;
      if (at >= events.length) {
        throw new Error(`Expected an event ${JSON.stringify(want)} in order; the journal has ${JSON.stringify(events.map((e) => ({ event: e.event, objectId: e.objectId, mutation: e.mutation })))}`);
      }
      at++;
    }
  }

  /**
   * Back to the start: the site as it was given, an empty journal and request log, no faults, no rate counters, no
   * automatic persisted queries, every subscription closed.
   */
  reset(): void {
    this.store = new MockStore(clone(this.initial), this.classes);
    this.journal.clear();
    this.requests.length = 0;
    this.faultQueue = [];
    this.rate.clear();
    this.apq.clear();
    this.delivered.clear();
    this.closeSubscriptions();
  }
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let at: unknown = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i] ?? '';
    if (Array.isArray(at)) at = at[Number(part)];
    else if (isRecord(at)) at = at[part];
    else return;
  }
  const last = parts[parts.length - 1] ?? '';
  if (Array.isArray(at)) at[Number(last)] = value;
  else if (isRecord(at)) at[last] = value;
}

/**
 * Creates a mock of an Exponential site's GraphQL API:
 *
 *   const mock = createMockServer({ site: mockSite().folder({ name: 'News' }), keys: [{ key: 'expk_test', scopes: ['graphql:read', 'graphql:write'] }] });
 *   const client = createClient({ url: 'https://www.example.com', fetch: mock.fetch, auth: apiKey('expk_test') });
 */
export function createMockServer(options: MockServerOptions = {}): MockServer {
  return new MockServer(options);
}
