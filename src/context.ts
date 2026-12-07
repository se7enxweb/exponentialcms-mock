/** What every resolver of the mock sees: the site, the request's user and siteaccess, and the cache tags it collects. */

import type { ClassInfo } from './classes.js';
import { MockApiError } from './errors.js';
import type { MockStore } from './store.js';
import type { MockEvent, MockKey, MockNode, MockObject, MockUser } from './types.js';

/** The siteaccess a request answers in, with every default filled in. */
export interface ResolvedSiteaccess {
  name: string;
  languages: string[];
  rootNodeId: number;
  baseUrl: string;
  enabled: boolean;
  mutations: boolean;
}

/** The settings of the server that resolvers read. */
export interface ResolverSettings {
  imageAliases: Record<string, number>;
  defaultImageAliases: string[];
  defaultListLimit: number;
  maxListLimit: number;
  searchEngine: 'eZSearchEngine' | 'eZSolr';
  schemaHash: string;
  previewSecret: string;
  previewTokenTtl: number;
  maxPreviewTokenTtl: number;
  uploadFromUrlHosts: string[];
  tagsRead: boolean;
  /** A workflow: what a publish or another change becomes (PENDING, CANCELLED) instead of going through. */
  workflow: ((change: { mutation: string; contentId: number | null; classIdentifier: string | null }) => 'PENDING' | 'CANCELLED' | undefined) | undefined;
}

/** The purge tags an answer collects, in the order the kernel names them. */
export class TagCollector {
  private readonly tags = new Set<string>();

  add(...tags: string[]): void {
    for (const tag of tags) this.tags.add(tag);
  }

  list(): string[] {
    return [...this.tags];
  }
}

/**
 * The context of one request.
 *
 * @example
 * ```ts
 * import { createMockServer, type MockContext, type MockResolvers } from '@exponentialcms/mock';
 *
 * const resolvers: MockResolvers = {
 *   Query: { whoAmI: (_source: unknown, _args: Record<string, unknown>, context: MockContext) => context.user.login },
 * };
 * const mock = createMockServer({ schema: 'type Query { whoAmI: String }', resolvers });
 * ```
 */
export interface MockContext {
  store: MockStore;
  settings: ResolverSettings;
  siteaccess: ResolvedSiteaccess;
  user: MockUser;
  signedInBy: 'anonymous' | 'token' | 'apikey' | 'session' | 'console';
  key: MockKey | undefined;
  tags: TagCollector;
  requestId: string;
  now: Date;
  introspection: boolean;
  /** The caller's address (X-Forwarded-For, else local): what limits of anonymous callers count by. */
  address: string;
  /** Appends an event to the journal (mutations). */
  emit(event: Omit<MockEvent, 'id' | 'seq' | 'time' | 'recipients'> & { time?: string; recipients?: number[] }): void;
}

/**
 * Content as the resolvers pass it: an object reached by a node, read in a language (and maybe a version).
 *
 * @example
 * ```ts
 * import { createMockServer, type ContentRef, type MockResolvers } from '@exponentialcms/mock';
 *
 * const resolvers: MockResolvers = {
 *   ArticleContent: { readingTime: (source) => ((source as ContentRef).objectId % 5) + 1 },
 * };
 * const mock = createMockServer({ resolvers });
 * ```
 */
export interface ContentRef {
  readonly __content: true;
  objectId: number;
  /** The node it was reached by (null: a draft of new content, without a location yet). */
  nodeId: number | null;
  /** The translation the fields are read in. */
  language: string;
  /** The language the query asked for (lists below it ask for the same). */
  requested: string | undefined;
  /** A version other than the published one (a draft, a preview). */
  version: number | undefined;
}

export interface LocationRef {
  readonly __location: true;
  nodeId: number;
  language: string;
  requested: string | undefined;
}

export function isContentRef(value: unknown): value is ContentRef {
  return typeof value === 'object' && value !== null && (value as { __content?: unknown }).__content === true;
}

/** The class of an object, when the schema shows it. */
export function classOf(ctx: MockContext, object: MockObject): ClassInfo | undefined {
  return ctx.store.classes.get(object.classIdentifier);
}

/** Whether the user may read the content of a section. */
export function readsSection(ctx: MockContext, sectionId: number): boolean {
  if (ctx.user.sections) return ctx.user.sections.includes(sectionId);
  if (ctx.user.anonymous) return ctx.store.data.sections.find((s) => s.id === sectionId)?.anonymousRead !== false;
  return true;
}

/** Whether the user may read published content at a node (or the object at all, without a node). */
export function canRead(ctx: MockContext, object: MockObject, node: MockNode | undefined): boolean {
  if (object.trash || object.currentVersion === 0 || !classOf(ctx, object)) return false;
  if (!readsSection(ctx, object.sectionId)) return false;
  if (node && !ctx.user.showHidden && ctx.store.invisible(node.id)) return false;
  return true;
}

/** The translation to read: the one asked for, else the first of the siteaccess the object has, else the main one. */
export function pickLanguage(ctx: MockContext, object: MockObject, requested: string | undefined, version?: number): string | undefined {
  const available = Object.keys(ctx.store.version(object, version)?.translations ?? {});
  if (requested && available.includes(requested)) return requested;
  for (const language of ctx.siteaccess.languages) {
    if (available.includes(language)) return language;
  }
  if (available.includes(object.mainLanguage) && (object.alwaysAvailable || version !== undefined)) return object.mainLanguage;
  return undefined;
}

/** Names the purge tags of content at a node: c, ct, s, l, pl and p of every node of its path. */
export function tagContent(ctx: MockContext, object: MockObject, nodeId: number | null): void {
  const info = classOf(ctx, object);
  ctx.tags.add(`c${object.id}`, `ct${info?.id ?? 0}`, `s${object.sectionId}`);
  if (nodeId === null) return;
  const node = ctx.store.node(nodeId);
  ctx.tags.add(`l${nodeId}`);
  if (node && node.parentId > 0) ctx.tags.add(`pl${node.parentId}`);
  for (const id of ctx.store.pathIds(nodeId)) {
    if (id !== 1) ctx.tags.add(`p${id}`);
  }
}

/** Content at a node as the user may read it, or null; names its tags. */
export function contentAt(ctx: MockContext, node: MockNode | undefined, requested: string | undefined): ContentRef | null {
  if (!node || node.objectId === 0) return null;
  const object = ctx.store.object(node.objectId);
  if (!object || !canRead(ctx, object, node)) return null;
  const language = pickLanguage(ctx, object, requested);
  if (!language) return null;
  tagContent(ctx, object, node.id);
  return { __content: true, objectId: object.id, nodeId: node.id, language, requested, version: undefined };
}

/** Content at its main location, or null. */
export function contentOf(ctx: MockContext, objectId: number, requested: string | undefined): ContentRef | null {
  const object = ctx.store.object(objectId);
  if (!object) return null;
  return contentAt(ctx, ctx.store.mainNode(object.id), requested);
}

export function badInput(message: string): MockApiError {
  return new MockApiError('BAD_USER_INPUT', message);
}
