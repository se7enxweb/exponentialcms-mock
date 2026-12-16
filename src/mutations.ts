/**
 * The mutations of the mock: they change the content in memory with the rules of the kernel (NOT_FOUND for content
 * the user may not read, FORBIDDEN for a change the user may not make, BAD_USER_INPUT for wrong input), answer a
 * ContentPayload, and note their events in the journal.
 */

import type { GraphQLFieldResolver } from 'graphql';
import type { ClassInfo } from './classes.js';
import { badInput, canRead, classOf, contentAt, pickLanguage, type ContentRef, type MockContext } from './context.js';
import { MockApiError } from './errors.js';
import type { MockEvent, MockNode, MockObject, MockTranslation, MockVersion } from './types.js';
import { base64url, fromBase64url, hmacHex, isRecord, isoTime } from './util.js';
import { isEmptyValue, safeFileName, valueFromInput, type UploadedFile } from './values.js';

type Args = Record<string, unknown>;
type Resolver = GraphQLFieldResolver<unknown, MockContext, Args>;
type Status = 'PUBLISHED' | 'DRAFT' | 'PENDING' | 'CANCELLED' | 'DONE' | 'TRASHED' | 'DELETED';

function notFound(what: string): MockApiError {
  return new MockApiError('NOT_FOUND', `${what} does not exist, or you may not read it.`);
}

function forbidden(message = 'You may not make this change.'): MockApiError {
  return new MockApiError('FORBIDDEN', message);
}

function int(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The user may change content: signed in, allowed to write, not a public read key. */
function requireWrite(ctx: MockContext): void {
  if (ctx.user.anonymous && ctx.user.canWrite !== true) throw forbidden('Anonymous requests may not change content.');
  if (ctx.user.canWrite === false || ctx.key?.public) throw forbidden();
}

/** Content the user may read (any location of it), else NOT_FOUND. */
function readable(ctx: MockContext, id: number): MockObject {
  const object = ctx.store.object(id);
  if (!object || object.trash || !classOf(ctx, object)) throw notFound(`Content ${id}`);
  if (object.currentVersion === 0) {
    // new content that is only a draft: its author (or an editor) may work on it
    if (object.versions.some((v) => v.creatorId === ctx.user.id) || (!ctx.user.anonymous && ctx.user.canWrite !== false)) return object;
    throw notFound(`Content ${id}`);
  }
  const nodes = ctx.store.nodesOf(object.id);
  if (!(nodes.length === 0 ? canRead(ctx, object, undefined) : nodes.some((n) => canRead(ctx, object, n)))) throw notFound(`Content ${id}`);
  return object;
}

/** A location the user may read, else NOT_FOUND. */
function readableNode(ctx: MockContext, id: number): MockNode {
  const node = ctx.store.node(id);
  if (!node) throw notFound(`Location ${id}`);
  if (node.objectId > 0) {
    const object = ctx.store.object(node.objectId);
    if (!object || !canRead(ctx, object, node)) throw notFound(`Location ${id}`);
  }
  return node;
}

function isTopLevel(ctx: MockContext, node: MockNode): boolean {
  return ctx.store.depth(node.id) <= 2 || node.id === ctx.siteaccess.rootNodeId;
}

function language(ctx: MockContext, given: string | undefined, fallback: string): string {
  const code = given ?? fallback;
  if (!ctx.store.data.languages.some((l) => l.code === code)) throw badInput(`There is no language ${code} in the installation.`);
  return code;
}

function uploaded(value: unknown): UploadedFile | null {
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    const name = typeof (value as Blob & { name?: unknown }).name === 'string' ? String((value as Blob & { name: string }).name) : 'upload';
    return { name, type: value.type, size: value.size };
  }
  return null;
}

/** Writes FieldInputs into fields; an attribute the class does not have, or a hidden one, is BAD_USER_INPUT. */
function applyFields(ctx: MockContext, info: ClassInfo, fields: Record<string, unknown>, inputs: unknown): void {
  for (const input of Array.isArray(inputs) ? inputs : []) {
    if (!isRecord(input)) continue;
    const identifier = String(input['identifier'] ?? '');
    const field = info.fields.find((f) => f.identifier === identifier);
    if (!field) throw badInput(`The class ${info.identifier} has no field ${identifier}.`);
    fields[field.identifier] = valueFromInput(
      { value: str(input['value']) ?? null, format: str(input['format']) ?? null, upload: uploaded(input['upload']) },
      ctx.store.valueContext(field),
    );
  }
}

function requireFields(info: ClassInfo, fields: Record<string, unknown>): void {
  const missing = info.fields.filter((f) => f.required && isEmptyValue(fields[f.identifier])).map((f) => f.identifier);
  if (missing.length > 0) throw badInput(`A new ${info.identifier} needs the fields ${missing.join(', ')}.`);
}

function copyTranslations(version: MockVersion | undefined): Record<string, MockTranslation> {
  return structuredClone(version?.translations ?? {});
}

/** Appends an event of content to the journal. */
function note(ctx: MockContext, kind: string, object: MockObject, extra: Partial<MockEvent> = {}): void {
  const version = ctx.store.version(object);
  const nodes = ctx.store.nodesOf(object.id);
  const main = ctx.store.mainNode(object.id);
  const lang = version?.language ?? object.mainLanguage;
  ctx.emit({
    event: kind,
    objectId: object.id,
    remoteId: object.remoteId,
    version: object.currentVersion || null,
    classIdentifier: object.classIdentifier,
    name: version?.translations[lang]?.name ?? version?.translations[object.mainLanguage]?.name ?? null,
    language: lang,
    languages: Object.keys(version?.translations ?? {}),
    nodeIds: nodes.map((n) => n.id),
    mainNodeId: main?.id ?? null,
    parentNodeIds: nodes.map((n) => n.parentId).filter((id) => id > 0),
    oldParentNodeId: null,
    newParentNodeId: null,
    mutation: null,
    migration: null,
    objectIds: [],
    data: {},
    pathStrings: nodes.map((n) => ctx.store.pathString(n.id)),
    tags: [],
    sectionId: object.sectionId,
    ...extra,
  });
}

/** What a mutation answers: its status, the ids, and the content as the user may now read it. */
function payload(ctx: MockContext, status: Status, object: MockObject | undefined, nodeId: number | null, version: number | null): Record<string, unknown> {
  let content: ContentRef | null = null;
  if (object && status !== 'TRASHED' && status !== 'DELETED' && status !== 'PENDING' && status !== 'CANCELLED') {
    if (status === 'DRAFT' && version !== null) {
      const draft = ctx.store.version(object, version);
      const main = ctx.store.mainNode(object.id);
      content = draft ? { __content: true, objectId: object.id, nodeId: main?.id ?? null, language: draft.language, requested: undefined, version } : null;
    } else {
      const node = nodeId !== null ? ctx.store.node(nodeId) : ctx.store.mainNode(object.id);
      content = contentAt(ctx, node, undefined);
    }
  }
  return { status, contentId: object?.id ?? null, nodeId, version, content };
}

/** Publishes a version: the object's current one, a location for new content, its event. */
function publishVersion(ctx: MockContext, object: MockObject, version: MockVersion, mutation: string): { status: Status; nodeId: number | null } {
  const decision = ctx.settings.workflow?.({ mutation, contentId: object.id, classIdentifier: object.classIdentifier });
  if (decision === 'CANCELLED') {
    object.versions = object.versions.filter((v) => v !== version);
    if (object.versions.length === 0) ctx.store.removeObject(object.id);
    return { status: 'CANCELLED', nodeId: null };
  }
  if (decision === 'PENDING') {
    return { status: 'PENDING', nodeId: ctx.store.mainNode(object.id)?.id ?? null };
  }
  const first = object.currentVersion === 0;
  for (const other of object.versions) {
    if (other.status === 'published') other.status = 'archived';
  }
  version.status = 'published';
  object.currentVersion = version.version;
  const now = isoTime(ctx.now);
  object.modified = now;
  const info = classOf(ctx, object);
  for (const translation of Object.values(version.translations)) {
    if (info) translation.name = ctx.store.computeName(info, translation.fields);
  }
  let nodeId: number | null = ctx.store.mainNode(object.id)?.id ?? null;
  if (first) {
    object.published = now;
    const parentId = version.parentNodeId ?? 2;
    const name = version.translations[object.mainLanguage]?.name ?? String(object.id);
    nodeId = ctx.store.nextNodeId();
    ctx.store.addNode({ id: nodeId, remoteId: `mock-node-${nodeId}`, parentId, objectId: object.id, priority: 0, hidden: false, sortField: 'PATH', sortOrder: 'ASC', segment: ctx.store.uniqueSegment(parentId, name) });
  } else {
    const name = version.translations[object.mainLanguage]?.name;
    for (const node of ctx.store.nodesOf(object.id)) {
      if (name) node.segment = ctx.store.uniqueSegment(node.parentId, name, node.id);
    }
  }
  note(ctx, first ? 'publish' : 'update', object);
  return { status: 'PUBLISHED', nodeId };
}

function newObject(ctx: MockContext, info: ClassInfo, lang: string, remoteId: string | undefined, fields: Record<string, unknown>, parentId: number): MockObject {
  if (remoteId !== undefined && ctx.store.objectByRemoteId(remoteId)) throw badInput(`The remote id ${remoteId} is taken.`);
  const id = ctx.store.nextObjectId();
  const now = isoTime(ctx.now);
  const object: MockObject = {
    id,
    remoteId: remoteId ?? `mock-object-${id}`,
    classIdentifier: info.identifier,
    sectionId: ctx.store.object(ctx.store.node(parentId)?.objectId ?? 0)?.sectionId ?? 1,
    ownerId: ctx.user.id,
    mainLanguage: lang,
    alwaysAvailable: true,
    published: null,
    modified: now,
    currentVersion: 0,
    versions: [{ version: 1, status: 'draft', language: lang, creatorId: ctx.user.id, created: now, translations: { [lang]: { name: ctx.store.computeName(info, fields), fields } }, parentNodeId: parentId }],
    states: Object.fromEntries(ctx.store.data.stateGroups.map((g) => [g.identifier, g.states[0] ?? ''])),
    trash: null,
  };
  ctx.store.addObject(object);
  return object;
}

function create(ctx: MockContext, mutation: string, args: { parentId: number; classIdentifier: string; language: string | undefined; remoteId: string | undefined; publish: boolean }, write: (info: ClassInfo, fields: Record<string, unknown>) => void): Record<string, unknown> {
  readableNode(ctx, args.parentId);
  const info = ctx.store.classes.get(args.classIdentifier);
  if (!info) throw badInput(`The class ${args.classIdentifier} is not in the schema.`);
  const lang = language(ctx, args.language, ctx.siteaccess.languages[0] ?? ctx.store.data.languages[0]?.code ?? 'eng-GB');
  requireWrite(ctx);
  const fields = ctx.store.normalizeFields(info, {});
  write(info, fields);
  requireFields(info, fields);
  const object = newObject(ctx, info, lang, args.remoteId, fields, args.parentId);
  const version = object.versions[0];
  if (!version) throw new MockApiError('INTERNAL', 'Internal server error');
  if (!args.publish) {
    note(ctx, 'mutation', object, { mutation, version: 1 });
    return payload(ctx, 'DRAFT', object, null, 1);
  }
  const done = publishVersion(ctx, object, version, mutation);
  if (done.status !== 'CANCELLED') note(ctx, 'mutation', object, { mutation });
  return payload(ctx, done.status, done.status === 'CANCELLED' ? undefined : object, done.nodeId, done.status === 'CANCELLED' ? null : 1);
}

function newVersion(ctx: MockContext, mutation: string, object: MockObject, lang: string, inputs: unknown, publish: boolean): Record<string, unknown> {
  const info = classOf(ctx, object);
  if (!info) throw notFound(`Content ${object.id}`);
  requireWrite(ctx);
  const translations = copyTranslations(ctx.store.version(object));
  // a language the object does not have yet starts as a copy of the main language (translateContent, or updateContent
  // in a new language)
  const main = translations[object.mainLanguage];
  const base = translations[lang] ?? (main ? structuredClone(main) : { name: '', fields: ctx.store.normalizeFields(info, {}) });
  applyFields(ctx, info, base.fields, inputs);
  base.name = ctx.store.computeName(info, base.fields);
  translations[lang] = base;
  const number = Math.max(0, ...object.versions.map((v) => v.version)) + 1;
  const version: MockVersion = { version: number, status: 'draft', language: lang, creatorId: ctx.user.id, created: isoTime(ctx.now), translations };
  object.versions.push(version);
  if (!publish) {
    note(ctx, 'mutation', object, { mutation, version: number });
    return payload(ctx, 'DRAFT', object, null, number);
  }
  const done = publishVersion(ctx, object, version, mutation);
  if (done.status !== 'CANCELLED') note(ctx, 'mutation', object, { mutation });
  return payload(ctx, done.status, object, done.nodeId, done.status === 'CANCELLED' ? null : number);
}

/** Removes locations: content whose every location goes is trashed (or deleted), with what is below. */
function remove(ctx: MockContext, nodes: MockNode[], trash: boolean): MockObject[] {
  const removing = new Set<number>();
  for (const node of nodes) {
    removing.add(node.id);
    for (const below of ctx.store.descendants(node.id, Number.MAX_SAFE_INTEGER)) removing.add(below.id);
  }
  const affected = new Map<number, MockNode>();
  for (const id of removing) {
    const node = ctx.store.node(id);
    if (node && node.objectId > 0 && !affected.has(node.objectId)) affected.set(node.objectId, node);
  }
  const gone: MockObject[] = [];
  for (const [objectId] of affected) {
    const object = ctx.store.object(objectId);
    if (!object) continue;
    const left = ctx.store.nodesOf(objectId).filter((n) => !removing.has(n.id));
    if (left.length > 0) continue;
    const main = ctx.store.mainNode(objectId);
    note(ctx, trash ? 'trash' : 'delete', object);
    if (trash && main) object.trash = { parentNodeId: main.parentId, nodeId: main.id, remoteId: main.remoteId };
    gone.push(object);
  }
  for (const id of removing) ctx.store.removeNode(id);
  if (!trash) for (const object of gone) ctx.store.removeObject(object.id);
  return gone;
}

/** A preview token: signed with the mock's secret, for one version in one language, until it expires. */
export function makePreviewToken(ctx: MockContext, contentId: number, version: number, lang: string, ttl: number): { token: string; expires: string } {
  const expires = Math.floor(ctx.now.getTime() / 1000) + ttl;
  const body = base64url(JSON.stringify({ o: contentId, v: version, l: lang, e: expires }));
  return { token: `exp1.${body}.${hmacHex(ctx.settings.previewSecret, body).slice(0, 32)}`, expires: isoTime(new Date(expires * 1000)) };
}

/** Reads a preview token; FORBIDDEN when it is not one of the mock's, was changed, or has expired. */
export function verifyPreviewToken(ctx: MockContext, token: string): { contentId: number; version: number; language: string } {
  const refused = new MockApiError('FORBIDDEN', 'The preview token is not valid or has expired.');
  const match = /^exp1\.([A-Za-z0-9_-]+)\.([0-9a-f]{32})$/.exec(token);
  if (!match || !match[1] || hmacHex(ctx.settings.previewSecret, match[1]).slice(0, 32) !== match[2]) throw refused;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromBase64url(match[1]) ?? '');
  } catch {
    throw refused;
  }
  if (!isRecord(parsed) || typeof parsed['o'] !== 'number' || typeof parsed['v'] !== 'number' || typeof parsed['l'] !== 'string' || typeof parsed['e'] !== 'number') throw refused;
  if (parsed['e'] < ctx.now.getTime() / 1000) throw refused;
  return { contentId: parsed['o'], version: parsed['v'], language: parsed['l'] };
}

function uploadArgs(args: Args): { parentId: number; name: string | undefined; alt: string | undefined; classIdentifier: string; fieldIdentifier: string; nameIdentifier: string; language: string | undefined; publish: boolean } {
  return {
    parentId: int(args['parentId']) ?? 0,
    name: str(args['name']),
    alt: str(args['alt']),
    classIdentifier: str(args['classIdentifier']) ?? 'image',
    fieldIdentifier: str(args['fieldIdentifier']) ?? 'image',
    nameIdentifier: str(args['nameIdentifier']) ?? 'name',
    language: str(args['language']),
    publish: args['publish'] !== false,
  };
}

function createFromFile(ctx: MockContext, mutation: string, file: UploadedFile, options: ReturnType<typeof uploadArgs>): Record<string, unknown> {
  return create(ctx, mutation, { parentId: options.parentId, classIdentifier: options.classIdentifier, language: options.language, remoteId: undefined, publish: options.publish }, (info, fields) => {
    const fileField = info.fields.find((f) => f.identifier === options.fieldIdentifier);
    if (!fileField || !['ezimage', 'ezbinaryfile', 'ezmedia'].includes(fileField.datatype)) throw badInput(`The class ${info.identifier} has no file field ${options.fieldIdentifier}.`);
    fields[fileField.identifier] = valueFromInput({ value: options.alt ?? null, format: 'RAW', upload: file }, ctx.store.valueContext(fileField));
    const nameField = info.fields.find((f) => f.identifier === options.nameIdentifier);
    if (nameField) {
      const name = options.name ?? safeFileName(file.name).replace(/\.[^.]*$/, '');
      fields[nameField.identifier] = valueFromInput({ value: name, format: 'RAW', upload: null }, ctx.store.valueContext(nameField));
    }
  });
}

export function mutationResolvers(): Record<string, Resolver> {
  return {
    createContent: (_s, args, ctx) =>
      create(
        ctx,
        'createContent',
        { parentId: int(args['parentId']) ?? 0, classIdentifier: String(args['classIdentifier']), language: str(args['language']), remoteId: str(args['remoteId']), publish: args['publish'] !== false },
        (info, fields) => applyFields(ctx, info, fields, args['fields']),
      ),
    updateContent: (_s, args, ctx) => {
      const object = readable(ctx, int(args['id']) ?? 0);
      const lang = language(ctx, str(args['language']), object.mainLanguage);
      return newVersion(ctx, 'updateContent', object, lang, args['fields'], args['publish'] !== false);
    },
    translateContent: (_s, args, ctx) => {
      const object = readable(ctx, int(args['id']) ?? 0);
      const lang = language(ctx, str(args['language']), object.mainLanguage);
      return newVersion(ctx, 'translateContent', object, lang, args['fields'] ?? [], args['publish'] !== false);
    },
    publishDraft: (_s, args, ctx) => {
      const object = readable(ctx, int(args['id']) ?? 0);
      const version = ctx.store.version(object, int(args['version']));
      if (!version || version.status !== 'draft') throw badInput(`Version ${String(args['version'])} of content ${object.id} is not a draft.`);
      requireWrite(ctx);
      const done = publishVersion(ctx, object, version, 'publishDraft');
      if (done.status !== 'CANCELLED') note(ctx, 'mutation', object, { mutation: 'publishDraft' });
      return payload(ctx, done.status, ctx.store.object(object.id), done.nodeId, version.version);
    },
    deleteContent: (_s, args, ctx) => {
      const id = int(args['id']);
      const nodeId = int(args['nodeId']);
      if ((id === undefined) === (nodeId === undefined)) throw badInput('deleteContent needs exactly one of id and nodeId.');
      const trash = args['trash'] !== false;
      let nodes: MockNode[];
      let object: MockObject;
      if (id !== undefined) {
        object = readable(ctx, id);
        nodes = ctx.store.nodesOf(object.id);
      } else {
        const node = readableNode(ctx, nodeId ?? 0);
        const found = ctx.store.object(node.objectId);
        if (!found) throw notFound(`Location ${nodeId ?? 0}`);
        object = found;
        nodes = [node];
      }
      if (nodes.some((n) => isTopLevel(ctx, n))) throw forbidden('A top-level location is never removed.');
      requireWrite(ctx);
      const gone = remove(ctx, nodes, trash);
      note(ctx, 'mutation', object, { mutation: 'deleteContent' });
      const status: Status = gone.some((o) => o.id === object.id) ? (trash ? 'TRASHED' : 'DELETED') : 'DELETED';
      return payload(ctx, status, object, nodeId ?? nodes[0]?.id ?? null, object.currentVersion || null);
    },
    moveContent: (_s, args, ctx) => {
      const node = readableNode(ctx, int(args['nodeId']) ?? 0);
      const target = readableNode(ctx, int(args['newParentId']) ?? 0);
      if (isTopLevel(ctx, node)) throw forbidden('A top-level location is never moved.');
      if (ctx.store.isBelow(target.id, node.id)) throw badInput('A location cannot move below itself.');
      requireWrite(ctx);
      const object = ctx.store.object(node.objectId);
      if (!object) throw notFound(`Location ${node.id}`);
      const oldParent = node.parentId;
      node.parentId = target.id;
      node.segment = ctx.store.uniqueSegment(target.id, node.segment, node.id);
      ctx.store.reindex();
      object.modified = isoTime(ctx.now);
      note(ctx, 'move', object, { nodeIds: [node.id], parentNodeIds: [target.id], oldParentNodeId: oldParent, newParentNodeId: target.id });
      note(ctx, 'mutation', object, { mutation: 'moveContent' });
      return payload(ctx, 'DONE', object, node.id, object.currentVersion);
    },
    hideContent: (_s, args, ctx) => hideOrReveal(ctx, int(args['nodeId']) ?? 0, true),
    revealContent: (_s, args, ctx) => hideOrReveal(ctx, int(args['nodeId']) ?? 0, false),
    addLocation: (_s, args, ctx) => {
      const object = readable(ctx, int(args['id']) ?? 0);
      const parent = readableNode(ctx, int(args['parentId']) ?? 0);
      if (ctx.store.nodesOf(object.id).some((n) => n.parentId === parent.id)) throw badInput(`Content ${object.id} is already below location ${parent.id}.`);
      requireWrite(ctx);
      const name = ctx.store.translation(object, object.mainLanguage)?.name ?? String(object.id);
      const nodeId = ctx.store.nextNodeId();
      ctx.store.addNode({ id: nodeId, remoteId: `mock-node-${nodeId}`, parentId: parent.id, objectId: object.id, priority: 0, hidden: false, sortField: 'PATH', sortOrder: 'ASC', segment: ctx.store.uniqueSegment(parent.id, name) });
      note(ctx, 'mutation', object, { mutation: 'addLocation' });
      return payload(ctx, 'DONE', object, nodeId, object.currentVersion);
    },
    assignSection: (_s, args, ctx) => {
      const node = readableNode(ctx, int(args['nodeId']) ?? 0);
      const sectionId = int(args['sectionId']) ?? 0;
      const scope = str(args['scope']) ?? 'subtree';
      if (!ctx.store.data.sections.some((s) => s.id === sectionId)) throw badInput(`There is no section ${sectionId}.`);
      if (scope !== 'subtree' && scope !== 'object') throw badInput('scope is subtree or object.');
      const object = ctx.store.object(node.objectId);
      if (!object) throw notFound(`Location ${node.id}`);
      requireWrite(ctx);
      object.sectionId = sectionId;
      if (scope === 'subtree') {
        for (const below of ctx.store.descendants(node.id, Number.MAX_SAFE_INTEGER)) {
          const other = ctx.store.object(below.objectId);
          if (other) other.sectionId = sectionId;
        }
      }
      note(ctx, 'mutation', object, { mutation: 'assignSection' });
      return payload(ctx, 'DONE', object, node.id, object.currentVersion);
    },
    setObjectStates: (_s, args, ctx) => {
      const object = readable(ctx, int(args['id']) ?? 0);
      const wanted: [string, string][] = [];
      for (const state of Array.isArray(args['states']) ? args['states'].map(String) : []) {
        const [group = '', identifier = ''] = state.split('/');
        if (group.startsWith('ez')) throw badInput(`The states of the kernel's group ${group} are not set here.`);
        const known = ctx.store.data.stateGroups.find((g) => g.identifier === group);
        if (!known || !known.states.includes(identifier)) throw badInput(`There is no object state ${state}.`);
        wanted.push([group, identifier]);
      }
      requireWrite(ctx);
      for (const [group, identifier] of wanted) object.states[group] = identifier;
      note(ctx, 'mutation', object, { mutation: 'setObjectStates' });
      return payload(ctx, 'DONE', object, ctx.store.mainNode(object.id)?.id ?? null, object.currentVersion);
    },
    restoreContent: (_s, args, ctx) => {
      const id = int(args['id']) ?? 0;
      const object = ctx.store.object(id);
      if (!object) throw notFound(`Content ${id}`);
      if (!object.trash) throw badInput(`Content ${id} is not in the trash.`);
      const parentId = int(args['parentId']) ?? object.trash.parentNodeId;
      const parent = ctx.store.node(parentId);
      if (!parent) throw badInput(int(args['parentId']) === undefined ? 'The original parent is gone: give parentId.' : `There is no location ${parentId}.`);
      readableNode(ctx, parentId);
      requireWrite(ctx);
      const name = ctx.store.translation(object, object.mainLanguage)?.name ?? String(id);
      const nodeId = ctx.store.nextNodeId();
      const remoteId = ctx.store.nodeByRemoteId(object.trash.remoteId) ? `mock-node-${nodeId}` : object.trash.remoteId;
      ctx.store.addNode({ id: nodeId, remoteId, parentId, objectId: id, priority: 0, hidden: false, sortField: 'PATH', sortOrder: 'ASC', segment: ctx.store.uniqueSegment(parentId, name) });
      object.trash = null;
      object.modified = isoTime(ctx.now);
      note(ctx, 'update', object);
      note(ctx, 'mutation', object, { mutation: 'restoreContent' });
      return payload(ctx, 'PUBLISHED', object, nodeId, object.currentVersion);
    },
    uploadImage: (_s, args, ctx) => {
      const file = uploaded(args['file']);
      if (!file) throw badInput('file is a file of a multipart request.');
      return createFromFile(ctx, 'uploadImage', file, uploadArgs(args));
    },
    uploadFromUrl: (_s, args, ctx) => {
      const url = String(args['url'] ?? '');
      const hosts = ctx.settings.uploadFromUrlHosts;
      if (hosts.length === 0) throw badInput('uploadFromUrl is switched off (graphql.ini UploadFromUrlHostList[] is empty).');
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw badInput('url is not an address.');
      }
      if (parsed.protocol !== 'https:') throw badInput('uploadFromUrl reads https addresses only.');
      if (!hosts.includes(parsed.hostname)) throw badInput(`The host ${parsed.hostname} is not in UploadFromUrlHostList[].`);
      const name = decodeURIComponent(parsed.pathname.split('/').pop() ?? '') || 'download';
      return createFromFile(ctx, 'uploadFromUrl', { name, type: '', size: 100_000 }, uploadArgs(args));
    },
    createPreviewToken: (_s, args, ctx) => {
      const object = readable(ctx, int(args['id']) ?? 0);
      if (ctx.user.anonymous) throw forbidden();
      const drafts = object.versions.filter((v) => v.status === 'draft' && v.creatorId === ctx.user.id);
      const number = int(args['version']) ?? (drafts.length > 0 ? Math.max(...drafts.map((d) => d.version)) : object.currentVersion);
      const version = ctx.store.version(object, number);
      if (!version) throw badInput(`Content ${object.id} has no version ${number}.`);
      const lang = str(args['language']) ?? pickLanguage(ctx, object, undefined, number) ?? version.language;
      if (!version.translations[lang]) throw badInput(`Version ${number} has no translation ${lang}.`);
      const ttl = Math.min(Math.max(1, int(args['ttl']) ?? ctx.settings.previewTokenTtl), ctx.settings.maxPreviewTokenTtl);
      const made = makePreviewToken(ctx, object.id, number, lang, ttl);
      note(ctx, 'mutation', object, { mutation: 'createPreviewToken' });
      return { token: made.token, expires: made.expires, contentId: object.id, version: number, language: lang };
    },
  };
}

function hideOrReveal(ctx: MockContext, nodeId: number, hide: boolean): Record<string, unknown> {
  const node = ctx.store.node(nodeId);
  if (!node || node.objectId === 0) throw notFound(`Location ${nodeId}`);
  const object = ctx.store.object(node.objectId);
  // a hidden location stays reachable for the one who reveals it
  if (!object || object.trash || !classOf(ctx, object) || object.currentVersion === 0) throw notFound(`Location ${nodeId}`);
  if (hide) readableNode(ctx, nodeId);
  requireWrite(ctx);
  node.hidden = hide;
  object.modified = isoTime(ctx.now);
  note(ctx, hide ? 'hide' : 'reveal', object, { nodeIds: [node.id], parentNodeIds: [node.parentId] });
  note(ctx, 'mutation', object, { mutation: hide ? 'hideContent' : 'revealContent' });
  return payload(ctx, 'DONE', object, node.id, object.currentVersion);
}
