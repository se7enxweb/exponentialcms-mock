/**
 * The resolvers of the mock: an executable schema from SDL, answered from the store the way the kernel answers it
 * (lookups, lists with cursors, search, languages, rights, cache tags, error codes).
 */

import {
  getNamedType,
  getNullableType,
  isAbstractType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  type GraphQLFieldResolver,
  type GraphQLObjectType,
  type GraphQLResolveInfo,
  type GraphQLSchema,
} from 'graphql';
import type { ClassFieldInfo, ClassInfo } from './classes.js';
import {
  badInput,
  canRead,
  classOf,
  contentAt,
  contentOf,
  isContentRef,
  pickLanguage,
  tagContent,
  type ContentRef,
  type LocationRef,
  type MockContext,
} from './context.js';
import { MockApiError } from './errors.js';
import { layoutForPath, layoutQuery, layoutValue } from './layouts.js';
import { purgeTags } from './journal.js';
import { mutationResolvers, verifyPreviewToken } from './mutations.js';
import { excerpt, htmlFromXml, isEmptyRichText, safeUrl, storedLinks, textFromXml, type StoredLink } from './richtext.js';
import type { MockEvent, MockNode, MockObject, MockTag } from './types.js';
import { cursorOf, isRecord, positionOf } from './util.js';
import { valueText, type StoredFile, type StoredImage } from './values.js';

/**
 * A resolver of yours: (source, args, context, info), as graphql-js calls it.
 *
 * @example
 * ```ts
 * import { MockApiError, type MockResolver } from '@exponentialcms/mock';
 *
 * const forbidden: MockResolver = () => {
 *   throw new MockApiError('FORBIDDEN', 'Not for you.');
 * };
 * ```
 */
export type MockResolver = GraphQLFieldResolver<unknown, MockContext, Record<string, unknown>>;

/**
 * Resolvers of yours, by type and field: they win over the mock's (root fields of extensions, a field of a class).
 *
 * @example
 * ```ts
 * import { createMockServer, type MockResolvers } from '@exponentialcms/mock';
 *
 * const resolvers: MockResolvers = { Query: { greeting: (_source, _args, context) => `Hello, ${context.user.name}` } };
 * const mock = createMockServer({ schema: 'type Query { greeting: String }', resolvers });
 * ```
 */
export type MockResolvers = Record<string, Record<string, MockResolver>>;

type Args = Record<string, unknown>;

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : undefined;
}

function intList(value: unknown): number[] | undefined {
  return Array.isArray(value) ? value.filter((v): v is number => typeof v === 'number') : undefined;
}

function refObject(ctx: MockContext, ref: ContentRef): MockObject {
  const object = ctx.store.object(ref.objectId);
  if (!object) throw new MockApiError('INTERNAL', 'Internal server error');
  return object;
}

function urlOf(ctx: MockContext, nodeId: number | null): string | null {
  if (nodeId === null) return null;
  const alias = ctx.store.urlAlias(nodeId, ctx.siteaccess.rootNodeId);
  return `${ctx.siteaccess.baseUrl}/${alias}`;
}

function locationRef(nodeId: number, ref: { language: string; requested: string | undefined }): LocationRef {
  return { __location: true, nodeId, language: ref.language, requested: ref.requested };
}

// lists

interface ListArgs {
  classes?: string[] | undefined;
  sortField?: string | undefined;
  sortOrder?: string | undefined;
  depth?: number | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  first?: number | undefined;
  after?: string | undefined;
}

function listArgs(args: Args): ListArgs {
  return {
    classes: stringList(args['classes']),
    sortField: optionalString(args['sortField']),
    sortOrder: optionalString(args['sortOrder']),
    depth: optionalInt(args['depth']),
    limit: optionalInt(args['limit']),
    offset: optionalInt(args['offset']),
    first: optionalInt(args['first']),
    after: optionalString(args['after']),
  };
}

interface Page {
  start: number;
  count: number;
}

/** Where a page starts and how long it is: first and after win over limit and offset. */
function pageOf(ctx: MockContext, args: ListArgs): Page {
  let start = 0;
  if (args.after !== undefined) {
    const position = positionOf(args.after);
    if (position === undefined) throw badInput('The cursor of after is not one this API gave.');
    start = position + 1;
  } else if (args.first === undefined && args.offset !== undefined) {
    start = Math.max(0, args.offset);
  }
  const wanted = args.first ?? args.limit ?? ctx.settings.defaultListLimit;
  return { start, count: Math.max(0, Math.min(wanted, ctx.settings.maxListLimit)) };
}

function compareBy(ctx: MockContext, field: string, language: string | undefined): (a: MockNode, b: MockNode) => number {
  const object = (n: MockNode): MockObject | undefined => ctx.store.object(n.objectId);
  const name = (n: MockNode): string => {
    const o = object(n);
    if (!o) return '';
    return ctx.store.translation(o, pickLanguage(ctx, o, language) ?? o.mainLanguage)?.name ?? '';
  };
  switch (field) {
    case 'PUBLISHED':
      return (a, b) => (object(a)?.published ?? '').localeCompare(object(b)?.published ?? '');
    case 'MODIFIED':
      return (a, b) => (object(a)?.modified ?? '').localeCompare(object(b)?.modified ?? '');
    case 'SECTION':
      return (a, b) => (object(a)?.sectionId ?? 0) - (object(b)?.sectionId ?? 0);
    case 'DEPTH':
      return (a, b) => ctx.store.depth(a.id) - ctx.store.depth(b.id);
    case 'CLASS_IDENTIFIER':
      return (a, b) => (object(a)?.classIdentifier ?? '').localeCompare(object(b)?.classIdentifier ?? '');
    case 'CLASS_NAME':
      return (a, b) => {
        const ca = object(a);
        const cb = object(b);
        return (ca ? (classOf(ctx, ca)?.name ?? '') : '').localeCompare(cb ? (classOf(ctx, cb)?.name ?? '') : '');
      };
    case 'PRIORITY':
      return (a, b) => a.priority - b.priority;
    case 'NAME':
      return (a, b) => name(a).localeCompare(name(b));
    case 'NODE_ID':
      return (a, b) => a.id - b.id;
    default: {
      // PATH: the order of the tree
      return (a, b) => {
        const pa = ctx.store.pathIds(a.id);
        const pb = ctx.store.pathIds(b.id);
        for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
          const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
          if (diff !== 0) return diff;
        }
        return pa.length - pb.length;
      };
    }
  }
}

/** A list of content (a page of it) as ContentConnection and SearchResult answer it. */
function connection(ctx: MockContext, nodes: MockNode[], page: Page, requested: string | undefined, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const items = nodes.slice(page.start, page.start + page.count);
  let refs: (ContentRef | null)[] | undefined;
  const read = (): (ContentRef | null)[] => (refs ??= items.map((n) => contentAt(ctx, n, requested)));
  return {
    ...extra,
    totalCount: nodes.length,
    nodes: () => read().filter((r): r is ContentRef => r !== null),
    // an edge's content is read (and tagged) only when its node is asked for, as the kernel does
    edges: () => items.map((n, i) => ({ cursor: cursorOf(page.start + i), node: () => refs?.[i] ?? contentAt(ctx, n, requested) })),
    pageInfo: {
      hasNextPage: page.start + items.length < nodes.length,
      hasPreviousPage: page.start > 0,
      startCursor: items.length > 0 ? cursorOf(page.start) : null,
      endCursor: items.length > 0 ? cursorOf(page.start + items.length - 1) : null,
    },
  };
}

/** The content below a location, as the user may read it. */
function childrenOf(ctx: MockContext, parentId: number, args: Args, requested: string | undefined): Record<string, unknown> {
  const list = listArgs(args);
  const parent = ctx.store.node(parentId);
  const empty = { start: 0, count: 0 };
  if (!parent) return connection(ctx, [], empty, requested);
  if (parent.objectId > 0) {
    const object = ctx.store.object(parent.objectId);
    if (!object || !canRead(ctx, object, parent)) return connection(ctx, [], empty, requested);
  }
  const depth = Math.max(1, list.depth ?? 1);
  ctx.tags.add(`pl${parentId}`);
  if (depth > 1) ctx.tags.add(`p${parentId}`);
  const page = pageOf(ctx, list);
  const classes = list.classes ? new Set(list.classes) : undefined;
  const found = ctx.store.descendants(parentId, depth).filter((node) => {
    const object = ctx.store.object(node.objectId);
    if (!object || (classes && !classes.has(object.classIdentifier))) return false;
    return canRead(ctx, object, node) && pickLanguage(ctx, object, requested) !== undefined;
  });
  const field = list.sortField ?? parent.sortField;
  const order = list.sortField !== undefined ? (list.sortOrder ?? 'ASC') : (list.sortOrder ?? parent.sortOrder);
  const compare = compareBy(ctx, field, requested);
  found.sort((a, b) => {
    const diff = compare(a, b);
    return (order === 'DESC' ? -diff : diff) || a.id - b.id;
  });
  return connection(ctx, found, page, requested);
}

// search

function searchWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}*]+/u)
    .filter((w) => w !== '');
}

function searchText(ctx: MockContext, object: MockObject, language: string): string {
  const info = classOf(ctx, object);
  const translation = ctx.store.translation(object, language);
  if (!info || !translation) return '';
  const parts = [translation.name];
  for (const field of info.fields) {
    if (field.searchable) parts.push(valueText(field.datatype, translation.fields[field.identifier], (id) => field.options.find((o) => o.id === id)?.name ?? null));
  }
  return parts.join(' ').toLowerCase();
}

function dayBound(value: string, end: boolean): number {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Date.parse(`${value}T${end ? '23:59:59' : '00:00:00'}Z`);
  return Date.parse(value);
}

function search(ctx: MockContext, args: Args): Record<string, unknown> {
  const text = optionalString(args['text'])?.trim() ?? '';
  const classes = stringList(args['classes']);
  const subtree = intList(args['subtree']);
  const sections = intList(args['sections']);
  const after = optionalString(args['publishedAfter']);
  const before = optionalString(args['publishedBefore']);
  const hasFilter = Boolean(classes?.length || subtree?.length || sections?.length || after || before);
  if (text === '' && !hasFilter) {
    throw badInput('search needs a text or a filter (classes, subtree, sections, publishedAfter, publishedBefore).');
  }
  for (const [name, value] of [['publishedAfter', after], ['publishedBefore', before]] as const) {
    if (value !== undefined && Number.isNaN(dayBound(value, false))) throw badInput(`${name} is not a date (ISO 8601).`);
  }
  ctx.tags.add('dq');
  const requested = optionalString(args['language']);
  const page = pageOf(ctx, listArgs(args));
  const engine = ctx.settings.searchEngine;
  const words = searchWords(text);
  const scored: { node: MockNode; score: number; object: MockObject }[] = [];
  if (!(engine === 'eZSearchEngine' && words.length === 0)) {
    for (const object of ctx.store.data.objects) {
      const node = ctx.store.mainNode(object.id);
      if (!node || !ctx.store.isBelow(node.id, ctx.siteaccess.rootNodeId) || !canRead(ctx, object, node)) continue;
      const language = pickLanguage(ctx, object, requested);
      if (!language) continue;
      if (classes?.length && !classes.includes(object.classIdentifier)) continue;
      if (subtree?.length && !subtree.some((id) => ctx.store.isBelow(node.id, id))) continue;
      if (sections?.length && !sections.includes(object.sectionId)) continue;
      const published = object.published ? Date.parse(object.published) : NaN;
      if (after && !(published >= dayBound(after, false))) continue;
      if (before && !(published <= dayBound(before, true))) continue;
      let score = 1;
      if (words.length > 0) {
        const tokens = searchWords(searchText(ctx, object, language));
        const hits = words.map((w) => tokens.filter((t) => (w.endsWith('*') ? t.startsWith(w.slice(0, -1)) : t === w)).length);
        if (hits.some((h) => h === 0)) continue;
        score = hits.reduce((a, b) => a + b, 0);
      }
      scored.push({ node, score, object });
    }
  }
  scored.sort((a, b) => b.score - a.score || (b.object.published ?? '').localeCompare(a.object.published ?? '') || a.node.id - b.node.id);
  const facets = (stringList(args['facets']) ?? []).map((field) => ({ field, values: engine === 'eZSolr' ? facetValues(ctx, field, scored.map((s) => s.object)) : [] }));
  return connection(
    ctx,
    scored.map((s) => s.node),
    page,
    requested,
    { engine, facets: engine === 'eZSolr' ? facets : [] },
  );
}

function facetValues(ctx: MockContext, field: string, objects: MockObject[]): { value: string; name: string | null; count: number }[] {
  const counts = new Map<string, { name: string | null; count: number }>();
  const add = (value: string, name: string | null): void => {
    const entry = counts.get(value) ?? { name, count: 0 };
    entry.count++;
    counts.set(value, entry);
  };
  for (const object of objects) {
    if (field === 'class') add(object.classIdentifier, classOf(ctx, object)?.name ?? null);
    else if (field === 'section') add(String(object.sectionId), ctx.store.data.sections.find((s) => s.id === object.sectionId)?.name ?? null);
    else if (field === 'year' && object.published) add(object.published.slice(0, 4), null);
    else if (field === 'author') add(String(object.ownerId), ctx.store.data.users.find((u) => u.id === object.ownerId)?.name ?? null);
  }
  return [...counts.entries()].map(([value, e]) => ({ value, name: e.name, count: e.count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

// tags (eztags)

function tagValue(ctx: MockContext, tag: MockTag, language: string | undefined): Record<string, unknown> {
  const tags = ctx.store.data.tags;
  const path = (): MockTag[] => {
    const out: MockTag[] = [];
    let parent = tags.find((t) => t.id === tag.parentId);
    const seen = new Set<number>();
    while (parent && !seen.has(parent.id)) {
      seen.add(parent.id);
      out.unshift(parent);
      parent = tags.find((t) => t.id === parent?.parentId);
    }
    return out;
  };
  return {
    id: tag.id,
    keyword: (language && tag.translations?.[language]) || tag.keyword,
    remoteId: tag.remoteId,
    parentId: tag.parentId,
    mainTagId: tag.mainTagId,
    isSynonym: tag.mainTagId > 0,
    depth: path().length + 1,
    pathString: `/${[...path().map((t) => t.id), tag.id].join('/')}/`,
    modified: tag.modified ?? null,
    languages: [ctx.store.data.languages[0]?.code ?? 'eng-GB', ...Object.keys(tag.translations ?? {})].filter((v, i, a) => a.indexOf(v) === i),
    url: `${ctx.siteaccess.baseUrl}/tags/view/${[...path(), tag].map((t) => encodeURIComponent(t.keyword)).join('/')}`,
    parent: () => {
      const parent = tags.find((t) => t.id === tag.parentId);
      return parent ? tagValue(ctx, parent, language) : null;
    },
    mainTag: () => {
      const main = tags.find((t) => t.id === tag.mainTagId);
      return main ? tagValue(ctx, main, language) : null;
    },
    path: () => path().map((t) => tagValue(ctx, t, language)),
    children: (args: Args) => {
      const below = tags.filter((t) => t.parentId === tag.id && t.mainTagId === 0);
      const offset = Math.max(0, optionalInt(args['offset']) ?? 0);
      const limit = Math.min(optionalInt(args['limit']) ?? ctx.settings.defaultListLimit, ctx.settings.maxListLimit);
      return below.slice(offset, offset + limit).map((t) => tagValue(ctx, t, language));
    },
    childrenCount: tags.filter((t) => t.parentId === tag.id && t.mainTagId === 0).length,
    synonyms: () => tags.filter((t) => t.mainTagId === tag.id).map((t) => tagValue(ctx, t, language)),
    content: (args: Args) => {
      ctx.tags.add('dq');
      const ids = new Set([tag.id, ...tags.filter((t) => t.mainTagId === tag.id).map((t) => t.id)]);
      const list = listArgs(args);
      const page = pageOf(ctx, list);
      const classes = list.classes ? new Set(list.classes) : undefined;
      const found: MockNode[] = [];
      for (const object of ctx.store.data.objects) {
        const info = classOf(ctx, object);
        const node = ctx.store.mainNode(object.id);
        if (!info || !node || !canRead(ctx, object, node) || !ctx.store.isBelow(node.id, ctx.siteaccess.rootNodeId)) continue;
        if (classes && !classes.has(object.classIdentifier)) continue;
        const translation = ctx.store.translation(object, object.mainLanguage);
        const tagged = info.fields.some((f) => f.datatype === 'eztags' && Array.isArray(translation?.fields[f.identifier]) && (translation?.fields[f.identifier] as unknown[]).some((id) => ids.has(Number(id))));
        if (tagged) found.push(node);
      }
      found.sort(compareBy(ctx, list.sortField ?? 'PATH', language));
      if (list.sortOrder === 'DESC') found.reverse();
      return connection(ctx, found, page, language);
    },
  };
}

// field values of classes

function imageValue(ctx: MockContext, ref: ContentRef, object: MockObject, field: ClassFieldInfo, index: number, image: StoredImage): Record<string, unknown> {
  const version = ref.version ?? object.currentVersion;
  const main = ctx.store.mainNode(object.id);
  const folder = main ? ctx.store.urlAlias(main.id, 2) || 'images' : 'images';
  const dot = image.fileName.lastIndexOf('.');
  const stem = dot > 0 ? image.fileName.slice(0, dot) : image.fileName;
  const ext = dot > 0 ? image.fileName.slice(dot + 1) : 'jpg';
  const attributeId = object.id * 100 + index + 1;
  const variant = (alias: string): Record<string, unknown> => {
    let width = image.width;
    let height = image.height;
    if (alias !== 'original') {
      const max = ctx.settings.imageAliases[alias];
      if (max === undefined) throw badInput(`There is no image alias ${alias} (image.ini [AliasSettings] AliasList[]).`);
      if (width > max) {
        height = Math.round((height * max) / width);
        width = max;
      }
    }
    const suffix = alias === 'original' ? '' : `_${alias}`;
    return {
      alias,
      url: `${ctx.siteaccess.baseUrl}/var/site/storage/images/${folder}/${attributeId}-${version}-${ref.language}/${stem}${suffix}.${ext}`,
      width,
      height,
      mimeType: image.mimeType,
    };
  };
  const aliasOf = (args: Args): string => optionalString(args['alias']) ?? 'original';
  void field;
  return {
    alt: image.alt,
    url: (args: Args) => variant(aliasOf(args))['url'],
    width: (args: Args) => variant(aliasOf(args))['width'],
    height: (args: Args) => variant(aliasOf(args))['height'],
    mimeType: (args: Args) => variant(aliasOf(args))['mimeType'],
    variations: (args: Args) => (stringList(args['aliases']) ?? ctx.settings.defaultImageAliases).map(variant),
  };
}

/** The most links of one rich text field that are resolved (the kernel's expGraphQLRichTextLinks::MAX_LINKS). */
const MAX_RICH_TEXT_LINKS = 500;

/** A link of RichText.links, as the kernel answers it. */
interface RichTextLinkValue {
  urlId: number | null;
  url: string | null;
  nodeId: number | null;
  objectId: number | null;
  nodeRemoteId: string | null;
  objectRemoteId: string | null;
  href: string | null;
  anchor: string | null;
}

/** An address of the site in the siteaccess (a URL alias, a module view, a relative address). */
function siteUrl(ctx: MockContext, path: string): string {
  return `${ctx.siteaccess.baseUrl}/${path.replace(/^\/+/, '')}`;
}

/**
 * A link of stored rich text resolved as the kernel resolves it (RichText.links, the site's XHTML output): the address
 * of the URL table (http, https, mailto, tel or relative only), the URL alias of content the user may read (of the
 * main node of an object), content/view/<view>/<node> for a link with a view, #anchor added; null for what does not
 * exist or may not be read, and then nothing more about it than the XML says. Notes the tags of linked locations.
 */
function resolveRichTextLink(ctx: MockContext, link: StoredLink, noteTags: boolean): RichTextLinkValue {
  const out: RichTextLinkValue = {
    urlId: link.urlId,
    url: null,
    nodeId: link.nodeId,
    objectId: link.objectId,
    nodeRemoteId: link.nodeRemoteId,
    objectRemoteId: link.objectRemoteId,
    href: null,
    anchor: link.anchor,
  };
  const external = (url: string | null): void => {
    out.url = safeUrl(url);
    out.href = out.url === null ? null : /^[a-z][a-z0-9+.-]*:/i.test(out.url) || out.url.startsWith('#') ? out.url : siteUrl(ctx, out.url);
  };
  let node: MockNode | undefined;
  let internal = false;
  let objectChecked = false;
  if (link.urlId !== null) {
    external(ctx.store.url(link.urlId) ?? null);
  } else if (link.nodeId !== null) {
    internal = true;
    node = ctx.store.node(link.nodeId);
  } else if (link.objectId !== null) {
    internal = true;
    objectChecked = true;
    const object = ctx.store.object(link.objectId);
    node = object && canRead(ctx, object, undefined) ? ctx.store.mainNode(object.id) : undefined;
  } else if (link.href !== null) {
    external(link.href);
  } else if (link.nodeRemoteId !== null) {
    internal = true;
    node = ctx.store.nodeByRemoteId(link.nodeRemoteId);
  } else if (link.objectRemoteId !== null) {
    internal = true;
    objectChecked = true;
    const object = ctx.store.objectByRemoteId(link.objectRemoteId);
    node = object && canRead(ctx, object, undefined) ? ctx.store.mainNode(object.id) : undefined;
  } else if (link.anchor !== null) {
    out.href = `#${link.anchor}`;
    return out;
  }
  if (internal && node && node.objectId > 0) {
    const object = ctx.store.object(node.objectId);
    if (object && (objectChecked || canRead(ctx, object, node))) {
      out.nodeId ??= node.id;
      out.objectId ??= object.id;
      out.nodeRemoteId ??= node.remoteId;
      out.objectRemoteId ??= object.remoteId;
      out.href = siteUrl(ctx, link.view !== null ? `content/view/${link.view}/${node.id}` : ctx.store.urlAlias(node.id, ctx.siteaccess.rootNodeId));
      if (noteTags) {
        ctx.tags.add(`l${node.id}`);
        if (node.parentId > 0) ctx.tags.add(`pl${node.parentId}`);
        for (const id of ctx.store.pathIds(node.id)) {
          if (id !== 1) ctx.tags.add(`p${id}`);
        }
      }
    }
  }
  // an id that did not resolve: its later publish purges the answer, as in the kernel
  if (noteTags && internal && out.href === null) {
    if (link.nodeId !== null) ctx.tags.add(`l${link.nodeId}`);
    else if (link.objectId !== null) ctx.tags.add(`c${link.objectId}`);
  }
  if (out.href !== null && link.anchor !== null) out.href += `#${link.anchor}`;
  return out;
}

function richTextValue(ctx: MockContext, xml: string): Record<string, unknown> {
  return {
    xml,
    // the kernel's html names no tags of linked locations; links does
    html: () => htmlFromXml(xml, (link) => resolveRichTextLink(ctx, link, false).href),
    text: () => textFromXml(xml),
    excerpt: (args: Args) => excerpt(textFromXml(xml), optionalInt(args['length']) ?? 200),
    // at most MAX_RICH_TEXT_LINKS are resolved, as in the kernel; the others are listed as stored with href null
    links: () =>
      storedLinks(xml).map((link, i) =>
        i < MAX_RICH_TEXT_LINKS
          ? resolveRichTextLink(ctx, link, true)
          : { urlId: link.urlId, url: null, nodeId: link.nodeId, objectId: link.objectId, nodeRemoteId: link.nodeRemoteId, objectRemoteId: link.objectRemoteId, href: null, anchor: link.anchor },
      ),
  };
}

/** The value of a class field, in the type of the schema's field. */
function fieldValue(ctx: MockContext, ref: ContentRef, field: ClassFieldInfo, index: number, info: GraphQLResolveInfo): unknown {
  const object = refObject(ctx, ref);
  const translation = ctx.store.translation(object, ref.language, ref.version);
  const value = translation?.fields[field.identifier];
  const nullable = getNullableType(info.returnType);
  const named = getNamedType(info.returnType);
  const isList = isListType(nullable);
  if (isScalarType(named)) {
    if (isList) {
      if (!Array.isArray(value)) return [];
      if (field.datatype === 'ezselection') return value.map((id) => field.options.find((o) => o.id === id)?.name ?? String(id));
      return value.map((v) => (typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)));
    }
    if (named.name === 'String') {
      if (value === null || value === undefined) return null;
      if (typeof value === 'string') return value;
      const text = valueText(field.datatype, value, (id) => field.options.find((o) => o.id === id)?.name ?? null);
      return text === '' ? null : text;
    }
    return value ?? null;
  }
  if (value === null || value === undefined) return isList ? [] : null;
  switch (named.name) {
    case 'RichText': {
      const xml = isRecord(value) && typeof value['xml'] === 'string' ? value['xml'] : '';
      return xml === '' || isEmptyRichText(xml) ? null : richTextValue(ctx, xml);
    }
    case 'Image':
      return isRecord(value) ? imageValue(ctx, ref, object, field, index, value as unknown as StoredImage) : null;
    case 'BinaryFile': {
      if (!isRecord(value)) return null;
      const file = value as unknown as StoredFile;
      const attributeId = object.id * 100 + index + 1;
      return { ...file, url: `${ctx.siteaccess.baseUrl}/content/download/${object.id}/${attributeId}/version/${ref.version ?? object.currentVersion}/file/${encodeURIComponent(file.fileName)}` };
    }
    case 'Price': {
      if (!isRecord(value)) return null;
      const price = Number(value['price'] ?? 0);
      const vat = Number(value['vatPercent'] ?? 0);
      const included = value['incVat'] !== false;
      const exVat = included ? price / (1 + vat / 100) : price;
      const incVat = included ? price : price * (1 + vat / 100);
      return { price, vatPercent: vat, incVat: Math.round(incVat * 100) / 100, exVat: Math.round(exVat * 100) / 100 };
    }
    case 'SelectionOption':
      return Array.isArray(value) ? value.map((id) => ({ id, name: field.options.find((o) => o.id === id)?.name ?? null })) : [];
    case 'Tag':
      return Array.isArray(value)
        ? value.map((id) => ctx.store.data.tags.find((t) => t.id === id)).filter((t): t is MockTag => t !== undefined).map((t) => tagValue(ctx, t, ref.language))
        : [];
    case 'EnhancedLink': {
      if (!isRecord(value)) return null;
      const contentId = typeof value['contentId'] === 'number' ? value['contentId'] : null;
      const target = contentId !== null ? contentOf(ctx, contentId, ref.requested) : null;
      return { ...value, url: target ? urlOf(ctx, target.nodeId) : (value['url'] ?? null), content: target };
    }
    default:
      break;
  }
  if (isAbstractType(named)) {
    // relations: Content and [Content!]!
    if (isList) {
      const ids = Array.isArray(value) ? value : [value];
      return ids.map((id) => contentOf(ctx, Number(id), ref.requested)).filter((r) => r !== null);
    }
    return contentOf(ctx, Number(Array.isArray(value) ? value[0] : value), ref.requested);
  }
  return value;
}

// the resolvers

function contentFields(): Record<string, MockResolver> {
  const obj = (ctx: MockContext, ref: ContentRef): MockObject => refObject(ctx, ref);
  const r = (fn: (ref: ContentRef, ctx: MockContext, args: Args) => unknown): MockResolver => (source, args, ctx) => fn(source as ContentRef, ctx, args);
  return {
    id: r((ref) => ref.objectId),
    remoteId: r((ref, ctx) => obj(ctx, ref).remoteId),
    name: r((ref, ctx) => ctx.store.translation(obj(ctx, ref), ref.language, ref.version)?.name ?? ''),
    classIdentifier: r((ref, ctx) => obj(ctx, ref).classIdentifier),
    className: r((ref, ctx) => classOf(ctx, obj(ctx, ref))?.name ?? obj(ctx, ref).classIdentifier),
    published: r((ref, ctx) => obj(ctx, ref).published),
    modified: r((ref, ctx) => obj(ctx, ref).modified),
    language: r((ref) => ref.language),
    languages: r((ref, ctx) => {
      const object = obj(ctx, ref);
      const codes = Object.keys(ctx.store.version(object, ref.version)?.translations ?? {});
      return [...codes.filter((c) => c === object.mainLanguage), ...codes.filter((c) => c !== object.mainLanguage)];
    }),
    mainLanguage: r((ref, ctx) => obj(ctx, ref).mainLanguage),
    ownerId: r((ref, ctx) => obj(ctx, ref).ownerId),
    ownerName: r((ref, ctx) => ctx.store.data.users.find((u) => u.id === obj(ctx, ref).ownerId)?.name ?? null),
    sectionId: r((ref, ctx) => obj(ctx, ref).sectionId),
    url: r((ref, ctx) => urlOf(ctx, ref.nodeId)),
    urlAlias: r((ref, ctx) => (ref.nodeId === null ? null : ctx.store.urlAlias(ref.nodeId, ctx.siteaccess.rootNodeId))),
    location: r((ref) => (ref.nodeId === null ? null : locationRef(ref.nodeId, ref))),
    mainLocation: r((ref, ctx) => {
      const main = ctx.store.mainNode(ref.objectId);
      return main ? locationRef(main.id, ref) : null;
    }),
    locations: r((ref, ctx) => {
      const object = obj(ctx, ref);
      return ctx.store
        .nodesOf(object.id)
        .filter((n) => ctx.user.showHidden || !ctx.store.invisible(n.id))
        .map((n) => locationRef(n.id, ref));
    }),
    parent: r((ref, ctx) => {
      if (ref.nodeId === null) {
        const draft = ctx.store.version(obj(ctx, ref), ref.version);
        return draft?.parentNodeId ? contentAt(ctx, ctx.store.node(draft.parentNodeId), ref.requested) : null;
      }
      const node = ctx.store.node(ref.nodeId);
      return node ? contentAt(ctx, ctx.store.node(node.parentId), ref.requested) : null;
    }),
    children: r((ref, ctx, args) => (ref.nodeId === null ? childrenOf(ctx, -1, args, ref.requested) : childrenOf(ctx, ref.nodeId, args, ref.requested))),
  };
}

function locationFields(): Record<string, MockResolver> {
  const node = (ctx: MockContext, ref: LocationRef): MockNode => {
    const found = ctx.store.node(ref.nodeId);
    if (!found) throw new MockApiError('INTERNAL', 'Internal server error');
    return found;
  };
  const r = (fn: (ref: LocationRef, ctx: MockContext, args: Args) => unknown): MockResolver => (source, args, ctx) => fn(source as LocationRef, ctx, args);
  return {
    id: r((ref) => ref.nodeId),
    remoteId: r((ref, ctx) => node(ctx, ref).remoteId),
    parentId: r((ref, ctx) => node(ctx, ref).parentId || null),
    depth: r((ref, ctx) => ctx.store.depth(ref.nodeId) - 1),
    pathString: r((ref, ctx) => ctx.store.pathString(ref.nodeId)),
    priority: r((ref, ctx) => node(ctx, ref).priority),
    hidden: r((ref, ctx) => node(ctx, ref).hidden),
    invisible: r((ref, ctx) => ctx.store.invisible(ref.nodeId)),
    urlAlias: r((ref, ctx) => ctx.store.urlAlias(ref.nodeId, ctx.siteaccess.rootNodeId)),
    url: r((ref, ctx) => urlOf(ctx, ref.nodeId)),
    content: r((ref, ctx) => contentAt(ctx, node(ctx, ref), ref.requested)),
    parent: r((ref, ctx) => contentAt(ctx, ctx.store.node(node(ctx, ref).parentId), ref.requested)),
    children: r((ref, ctx, args) => childrenOf(ctx, ref.nodeId, args, ref.requested)),
    layout: r((ref, ctx) => layoutValue(ctx, layoutForPath(ctx, ctx.store.urlAlias(ref.nodeId, ctx.siteaccess.rootNodeId)))),
  };
}

function exactlyOne(args: Args, names: string[]): string | undefined {
  const given = names.filter((n) => args[n] !== undefined && args[n] !== null);
  return given.length === 1 ? given[0] : undefined;
}

function queryFields(): Record<string, MockResolver> {
  return {
    node: (_source, args, ctx) => {
      const by = exactlyOne(args, ['id', 'remoteId', 'path', 'urlAlias']);
      if (!by) throw badInput('node needs exactly one of id, remoteId, path and urlAlias.');
      const language = optionalString(args['language']);
      const value = args[by];
      const node =
        by === 'id' ? ctx.store.node(Number(value))
        : by === 'remoteId' ? ctx.store.nodeByRemoteId(String(value))
        : by === 'path' ? ctx.store.nodeByPath(String(value))
        : ctx.store.nodeByUrlAlias(String(value), ctx.siteaccess.rootNodeId);
      return contentAt(ctx, node, language);
    },
    content: (_source, args, ctx) => {
      const by = exactlyOne(args, ['id', 'remoteId']);
      if (!by) throw badInput('content needs exactly one of id and remoteId.');
      const version = optionalInt(args['version']);
      if (version !== undefined && by !== 'id') throw badInput('content takes version only with id.');
      const object = by === 'id' ? ctx.store.object(Number(args['id'])) : ctx.store.objectByRemoteId(String(args['remoteId']));
      if (!object) return null;
      const requested = optionalString(args['language']);
      if (version === undefined || version === object.currentVersion) {
        return contentOf(ctx, object.id, requested);
      }
      return readVersion(ctx, object, version, requested, false);
    },
    preview: (_source, args, ctx) => {
      const token = verifyPreviewToken(ctx, String(args['token'] ?? ''));
      const object = ctx.store.object(token.contentId);
      if (!object) throw new MockApiError('FORBIDDEN', 'The preview token is not valid or has expired.');
      return readVersion(ctx, object, token.version, token.language, true);
    },
    children: (_source, args, ctx) => childrenOf(ctx, Number(args['parentId']), args, optionalString(args['language'])),
    search: (_source, args, ctx) => search(ctx, args),
    currentUser: (_source, _args, ctx) => ({
      id: ctx.user.id,
      login: ctx.user.anonymous ? null : ctx.user.login,
      name: ctx.user.name,
      anonymous: ctx.user.anonymous === true,
      signedInBy: ctx.signedInBy,
    }),
    siteaccess: (_source, _args, ctx) => ({
      name: ctx.siteaccess.name,
      languages: ctx.siteaccess.languages,
      rootNodeId: ctx.siteaccess.rootNodeId,
      schemaHash: ctx.settings.schemaHash,
    }),
    translations: (_source, _args, ctx) => ctx.store.data.languages.map((l) => ({ code: l.code, name: l.name })),
    contentClasses: (_source, args, ctx) => {
      if (!ctx.introspection) throw new MockApiError('INTROSPECTION_DISABLED', 'This request may not read the schema (introspection).');
      const wanted = stringList(args['identifiers']);
      return [...ctx.store.classes.values()]
        .filter((c) => !wanted || wanted.includes(c.identifier))
        .map((c: ClassInfo) => ({
          identifier: c.identifier,
          typeName: c.typeName,
          name: c.name,
          description: c.description,
          container: c.container,
          fields: c.fields.map((f) => ({ ...f })),
        }));
    },
    tag: (_source, args, ctx) => {
      const by = exactlyOne(args, ['id', 'remoteId', 'path']);
      if (!by) throw badInput('tag needs exactly one of id, remoteId and path.');
      if (!ctx.settings.tagsRead) return null;
      const tags = ctx.store.data.tags;
      let tag: MockTag | undefined;
      if (by === 'id') tag = tags.find((t) => t.id === args['id']);
      else if (by === 'remoteId') tag = tags.find((t) => t.remoteId === args['remoteId']);
      else {
        let parentId = 0;
        for (const keyword of String(args['path']).split('/').filter((p) => p !== '')) {
          tag = tags.find((t) => t.parentId === parentId && t.keyword.toLowerCase() === keyword.toLowerCase());
          if (!tag) break;
          parentId = tag.id;
        }
      }
      return tag ? tagValue(ctx, tag, optionalString(args['language'])) : null;
    },
    tags: (_source, args, ctx) => {
      if (!ctx.settings.tagsRead) return [];
      const keyword = optionalString(args['keyword']);
      const parentId = optionalInt(args['parentId']) ?? 0;
      const offset = Math.max(0, optionalInt(args['offset']) ?? 0);
      const limit = Math.min(optionalInt(args['limit']) ?? ctx.settings.defaultListLimit, ctx.settings.maxListLimit);
      const found = ctx.store.data.tags.filter((t) => (keyword !== undefined ? t.keyword.toLowerCase() === keyword.toLowerCase() : t.parentId === parentId && t.mainTagId === 0));
      return found.slice(offset, offset + limit).map((t) => tagValue(ctx, t, optionalString(args['language'])));
    },
    layout: (_source, args, ctx) => layoutQuery(ctx, args),
  };
}

/** A version other than the published one: a draft of one's own, any version for an editor, any for a preview. */
function readVersion(ctx: MockContext, object: MockObject, version: number, requested: string | undefined, preview: boolean): ContentRef | null {
  const found = ctx.store.version(object, version);
  if (!found || !classOf(ctx, object)) return null;
  if (!preview && (ctx.user.anonymous || (found.creatorId !== ctx.user.id && ctx.user.canWrite === false))) return null;
  const language = pickLanguage(ctx, object, requested, version) ?? found.language;
  const main = ctx.store.mainNode(object.id);
  tagContent(ctx, object, main?.id ?? null);
  return { __content: true, objectId: object.id, nodeId: main?.id ?? null, language, requested, version };
}

function subscriptionFields(): Record<string, MockResolver> {
  const event: MockResolver = (source) => (source as { __event?: MockEvent }).__event ?? null;
  return { contentEvents: event, contentPublished: event, contentUpdated: event, contentDeleted: event, contentMoved: event, contentHidden: event };
}

function eventFields(): Record<string, MockResolver> {
  return {
    data: (source) => Object.entries((source as MockEvent).data).map(([name, value]) => (Array.isArray(value) ? { name, value: null, values: value.map(String) } : { name, value: value === null ? null : String(value), values: null })),
    event: (source) => String((source as MockEvent).event).replace(/\./g, '_'),
    purgeTags: (source) => purgeTags(source as MockEvent),
    content: (source, args, ctx) => {
      const event = source as MockEvent;
      if (event.objectId === null || event.event === 'trash' || event.event === 'delete') return null;
      return contentOf(ctx, event.objectId, optionalString(args['language']));
    },
  };
}

function setResolvers(type: GraphQLObjectType, resolvers: Record<string, MockResolver>): void {
  const fields = type.getFields();
  for (const [name, resolve] of Object.entries(resolvers)) {
    const field = fields[name];
    if (field) field.resolve = resolve as GraphQLFieldResolver<unknown, unknown>;
  }
}

/** A resolver for a root field the mock has no answer for: null, an empty list, or an error for a non-null value. */
function fallback(typeName: string, fieldName: string, nonNull: boolean, list: boolean): MockResolver {
  return () => {
    if (list) return [];
    if (!nonNull) return null;
    throw new MockApiError('INTERNAL', `The mock has no answer for ${typeName}.${fieldName}: give one with the option resolvers.`);
  };
}

/** Attaches the mock's resolvers (and yours) to a schema built from SDL. */
export function attachResolvers(schema: GraphQLSchema, classes: ClassInfo[], custom: MockResolvers = {}): void {
  const byType = new Map(classes.map((c) => [c.typeName, c]));
  for (const root of [schema.getQueryType(), schema.getMutationType(), schema.getSubscriptionType()]) {
    if (!root) continue;
    for (const field of Object.values(root.getFields())) {
      const type = field.type;
      field.resolve = fallback(root.name, field.name, isNonNullType(type), isListType(getNullableType(type))) as GraphQLFieldResolver<unknown, unknown>;
    }
  }
  const query = schema.getQueryType();
  if (query) setResolvers(query, queryFields());
  const mutation = schema.getMutationType();
  if (mutation) setResolvers(mutation, mutationResolvers());
  const subscription = schema.getSubscriptionType();
  if (subscription) setResolvers(subscription, subscriptionFields());

  const content = contentFields();
  const contentInterface = schema.getType('Content');
  if (isInterfaceType(contentInterface)) {
    contentInterface.resolveType = (value: unknown, ctx: unknown) => {
      if (!isContentRef(value)) return undefined;
      const object = (ctx as MockContext).store.object(value.objectId);
      return object ? (ctx as MockContext).store.classes.get(object.classIdentifier)?.typeName : undefined;
    };
  }
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type) || type.name.startsWith('__')) continue;
    if (type.getInterfaces().some((i) => i.name === 'Content')) {
      setResolvers(type, content);
      const info = byType.get(type.name);
      if (info) {
        const fields = type.getFields();
        info.fields.forEach((f, index) => {
          const target = fields[f.fieldName];
          if (target) target.resolve = ((source: unknown, _args: unknown, ctx: MockContext, resolveInfo: GraphQLResolveInfo) => fieldValue(ctx, source as ContentRef, f, index, resolveInfo)) as GraphQLFieldResolver<unknown, unknown>;
        });
      }
    } else if (type.name === 'Location') {
      setResolvers(type, locationFields());
    } else if (type.name === 'ContentEvent') {
      setResolvers(type, eventFields());
    }
  }
  for (const [typeName, fields] of Object.entries(custom)) {
    const type = schema.getType(typeName);
    if (!isObjectType(type)) throw new TypeError(`resolvers: the schema has no object type ${typeName}`);
    for (const name of Object.keys(fields)) {
      if (!type.getFields()[name]) throw new TypeError(`resolvers: ${typeName} has no field ${name}`);
    }
    setResolvers(type, fields);
  }
}

