/**
 * The content of a mock site in memory: objects, versions, translations, locations, sections, states, tags and the
 * trash, with the lookups the resolvers need (by id, remote id, path and URL alias) and the changes the mutations make.
 */

import type { ClassFieldInfo, ClassInfo } from './classes.js';
import type { MockNode, MockObject, MockSiteData, MockTranslation, MockVersion } from './types.js';
import { normalizeValue, valueText, type ValueContext } from './values.js';
import { slugify } from './util.js';

/**
 * The site of a mock, for a test that looks at it or changes it directly:
 *
 *   mock.store.object(51)?.sectionId;          // 1
 *   mock.store.node(61)!.hidden = true;        // the next query sees it hidden
 *
 * @example
 * ```ts
 * import type { MockStore } from '@exponentialcms/mock';
 *
 * const store: MockStore = mock.store;
 * console.log(store.object(51)?.sectionId);
 * const node = store.node(61);
 * if (node) node.hidden = true; // the next query sees it hidden
 * ```
 */
export class MockStore {
  readonly data: MockSiteData;
  readonly classes: Map<string, ClassInfo>;
  readonly classesByType: Map<string, ClassInfo>;
  private readonly nodes = new Map<number, MockNode>();
  private readonly objects = new Map<number, MockObject>();
  private children = new Map<number, MockNode[]>();
  private nodesByObject = new Map<number, MockNode[]>();

  constructor(data: MockSiteData, classes: ClassInfo[]) {
    this.data = data;
    this.classes = new Map(classes.map((c) => [c.identifier, c]));
    this.classesByType = new Map(classes.map((c) => [c.typeName, c]));
    for (const object of data.objects) this.objects.set(object.id, object);
    for (const node of data.nodes) this.nodes.set(node.id, node);
    if (!this.nodes.has(1)) {
      const top: MockNode = { id: 1, remoteId: '629709ba256fe317c3ddcee35453a96a', parentId: 0, objectId: 0, priority: 0, hidden: false, sortField: 'PATH', sortOrder: 'ASC', segment: '' };
      data.nodes.unshift(top);
      this.nodes.set(1, top);
    }
    this.reindex();
    this.normalizeAll();
    for (const node of data.nodes) {
      const object = this.objects.get(node.objectId);
      if (object && node.segment === '') {
        node.segment = this.uniqueSegment(node.parentId, this.translation(object, object.mainLanguage)?.name ?? String(node.id), node.id);
      }
    }
  }

  /** Builds the indexes again after a change of locations. */
  reindex(): void {
    this.children = new Map();
    this.nodesByObject = new Map();
    for (const node of this.data.nodes) {
      if (node.parentId > 0) {
        const list = this.children.get(node.parentId) ?? [];
        list.push(node);
        this.children.set(node.parentId, list);
      }
      if (node.objectId > 0) {
        const list = this.nodesByObject.get(node.objectId) ?? [];
        list.push(node);
        this.nodesByObject.set(node.objectId, list);
      }
    }
  }

  private normalizeAll(): void {
    for (const object of this.data.objects) {
      const info = this.classes.get(object.classIdentifier);
      if (!info) continue;
      for (const version of object.versions) {
        for (const translation of Object.values(version.translations)) {
          translation.fields = this.normalizeFields(info, translation.fields);
          if (!translation.name) translation.name = this.computeName(info, translation.fields);
        }
      }
    }
  }

  /** The stored form of fields given in a fixture, every attribute of the class present. */
  normalizeFields(info: ClassInfo, fields: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const field of info.fields) {
      const raw = Object.prototype.hasOwnProperty.call(fields, field.identifier)
        ? fields[field.identifier]
        : Object.prototype.hasOwnProperty.call(fields, field.fieldName)
          ? fields[field.fieldName]
          : undefined;
      out[field.identifier] = normalizeValue(raw, this.valueContext(field));
    }
    return out;
  }

  valueContext(field: ClassFieldInfo): ValueContext {
    return {
      field,
      resolveObject: (ref) => {
        if (typeof ref === 'number') return this.objects.has(ref) ? ref : null;
        if (/^\d+$/.test(ref)) return this.objects.has(Number(ref)) ? Number(ref) : null;
        return this.objectByRemoteId(ref)?.id ?? null;
      },
      resolveTag: (ref) => {
        if (typeof ref === 'number') return this.data.tags.some((t) => t.id === ref) ? ref : null;
        return this.data.tags.find((t) => t.keyword === ref || t.remoteId === ref)?.id ?? null;
      },
      urlId: (url) => this.urlId(url),
    };
  }

  /** The id of an external address in the URL table (`urls`, the kernel's ezurl), added when it is not there yet. */
  urlId(url: string): number {
    const urls = (this.data.urls ??= []);
    const found = urls.find((u) => u.url === url);
    if (found) return found.id;
    const id = urls.reduce((max, u) => Math.max(max, u.id), 0) + 1;
    urls.push({ id, url });
    return id;
  }

  /** The address of an entry of the URL table, or undefined. */
  url(id: number): string | undefined {
    return this.data.urls?.find((u) => u.id === id)?.url;
  }

  /** The name of an object from its fields: name, title, first and last name, else the first text. */
  computeName(info: ClassInfo, fields: Record<string, unknown>): string {
    const text = (id: string): string => {
      const field = info.fields.find((f) => f.identifier === id);
      return field ? valueText(field.datatype, fields[id]).trim() : '';
    };
    for (const id of ['name', 'title', 'short_name', 'short_title']) {
      if (text(id) !== '') return text(id);
    }
    const person = `${text('first_name')} ${text('last_name')}`.trim();
    if (person !== '') return person;
    for (const field of info.fields) {
      if (field.datatype === 'ezstring' && text(field.identifier) !== '') return text(field.identifier);
    }
    return info.name;
  }

  // lookups

  node(id: number): MockNode | undefined {
    return this.nodes.get(id);
  }

  object(id: number): MockObject | undefined {
    return this.objects.get(id);
  }

  objectByRemoteId(remoteId: string): MockObject | undefined {
    return this.data.objects.find((o) => o.remoteId === remoteId);
  }

  nodeByRemoteId(remoteId: string): MockNode | undefined {
    return this.data.nodes.find((n) => n.remoteId === remoteId);
  }

  childNodes(parentId: number): MockNode[] {
    return this.children.get(parentId) ?? [];
  }

  nodesOf(objectId: number): MockNode[] {
    return this.nodesByObject.get(objectId) ?? [];
  }

  /** The main location: the first location the object got. */
  mainNode(objectId: number): MockNode | undefined {
    const nodes = this.nodesOf(objectId);
    return nodes.length === 0 ? undefined : nodes.reduce((a, b) => (a.id <= b.id ? a : b));
  }

  /** The node ids from the top node 1 down to the node. */
  pathIds(nodeId: number): number[] {
    const out: number[] = [];
    let node = this.nodes.get(nodeId);
    const seen = new Set<number>();
    while (node && !seen.has(node.id)) {
      seen.add(node.id);
      out.unshift(node.id);
      node = node.parentId > 0 ? this.nodes.get(node.parentId) : undefined;
    }
    return out;
  }

  pathString(nodeId: number): string {
    return `/${this.pathIds(nodeId).join('/')}/`;
  }

  /** The depth of a node: the top node 1 is 1. */
  depth(nodeId: number): number {
    return this.pathIds(nodeId).length;
  }

  /** Hidden itself or below a hidden location. */
  invisible(nodeId: number): boolean {
    return this.pathIds(nodeId).some((id) => this.nodes.get(id)?.hidden === true);
  }

  /** The URL alias of a node in a siteaccess with this root node: about/company; "" for the root. */
  urlAlias(nodeId: number, rootNodeId: number): string {
    const path = this.pathIds(nodeId);
    const at = path.indexOf(rootNodeId);
    const below = at >= 0 ? path.slice(at + 1) : path.slice(2);
    return below.map((id) => this.nodes.get(id)?.segment ?? String(id)).join('/');
  }

  /** The node of a URL alias in a siteaccess ("" and "/" are its root). */
  nodeByUrlAlias(alias: string, rootNodeId: number): MockNode | undefined {
    const parts = alias.split('/').filter((p) => p !== '');
    let node = this.nodes.get(rootNodeId);
    for (const part of parts) {
      if (!node) return undefined;
      const lower = decodeURIComponent(part).toLowerCase();
      node = this.childNodes(node.id).find((c) => c.segment.toLowerCase() === lower);
    }
    if (node || parts.length === 0) return node;
    return undefined;
  }

  nodeByPath(pathString: string): MockNode | undefined {
    const ids = pathString.split('/').filter((p) => p !== '');
    const last = ids[ids.length - 1];
    if (!last || !/^\d+$/.test(last)) return undefined;
    const node = this.nodes.get(Number(last));
    return node && this.pathString(node.id) === `/${ids.join('/')}/` ? node : undefined;
  }

  /** Whether a node is at or below another. */
  isBelow(nodeId: number, ancestorId: number): boolean {
    return this.pathIds(nodeId).includes(ancestorId);
  }

  /** Every node below a node, depth first, down to `depth` levels. */
  descendants(nodeId: number, depth: number): MockNode[] {
    const out: MockNode[] = [];
    const walk = (id: number, level: number): void => {
      for (const child of this.childNodes(id)) {
        out.push(child);
        if (level < depth) walk(child.id, level + 1);
      }
    };
    walk(nodeId, 1);
    return out;
  }

  version(object: MockObject, version?: number): MockVersion | undefined {
    const wanted = version ?? object.currentVersion;
    return object.versions.find((v) => v.version === wanted);
  }

  translation(object: MockObject, language: string, version?: number): MockTranslation | undefined {
    return this.version(object, version)?.translations[language];
  }

  // changes

  nextObjectId(): number {
    return Math.max(49, ...this.data.objects.map((o) => o.id)) + 1;
  }

  nextNodeId(): number {
    return Math.max(59, ...this.data.nodes.map((n) => n.id)) + 1;
  }

  addObject(object: MockObject): void {
    this.data.objects.push(object);
    this.objects.set(object.id, object);
  }

  removeObject(objectId: number): void {
    this.data.objects = this.data.objects.filter((o) => o.id !== objectId);
    this.objects.delete(objectId);
  }

  /** A part of a URL alias that no sibling below the parent has yet. */
  uniqueSegment(parentId: number, name: string, exceptNodeId = 0): string {
    const base = slugify(name);
    const taken = new Set(this.childNodes(parentId).filter((n) => n.id !== exceptNodeId).map((n) => n.segment.toLowerCase()));
    if (!taken.has(base)) return base;
    for (let i = 2; ; i++) {
      if (!taken.has(`${base}${i}`)) return `${base}${i}`;
    }
  }

  addNode(node: MockNode): void {
    this.data.nodes.push(node);
    this.nodes.set(node.id, node);
    this.reindex();
  }

  removeNode(nodeId: number): void {
    this.data.nodes = this.data.nodes.filter((n) => n.id !== nodeId);
    this.nodes.delete(nodeId);
    this.reindex();
  }
}
