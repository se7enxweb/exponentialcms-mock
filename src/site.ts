/**
 * The fixture builder: a content tree written as code, with the defaults of a fresh installation (the top node 1,
 * the root folder at node 2, the sections, the anonymous user and the administrator).
 *
 *   const site = mockSite()
 *     .folder({ name: 'News' }, (news) => news
 *       .article({ title: 'Hello', intro: 'The first story.', body: '<p>Text with <strong>markup</strong>.</p>' }))
 *     .image({ name: 'Harbour', remoteId: 'harbour', image: { fileName: 'harbour.jpg', width: 1600, height: 900 } });
 */

import type { MockLanguage, MockLayout, MockNode, MockObject, MockSection, MockSiteData, MockStateGroup, MockTag, MockUser } from './types.js';
import { isoTime } from './util.js';

/**
 * The names of common content languages.
 *
 * @example
 * ```ts
 * import { LANGUAGE_NAMES } from '@exponentialcms/mock';
 *
 * console.log(LANGUAGE_NAMES['ger-DE']); // German
 * ```
 */
export const LANGUAGE_NAMES: Record<string, string> = {
  'eng-GB': 'English (United Kingdom)',
  'eng-US': 'English (American)',
  'ger-DE': 'German',
  'fre-FR': 'French (France)',
  'nor-NO': 'Norwegian (Bokmal)',
  'esl-ES': 'Spanish (Spain)',
  'ita-IT': 'Italian',
  'dut-NL': 'Dutch',
  'pol-PL': 'Polish',
  'por-PT': 'Portuguese',
  'swe-SE': 'Swedish',
  'qlo-ZZ': 'Lorem Ipsum',
};

/**
 * The sections of a fresh installation (standard, users, media, restricted); anonymous users read standard and media
 * only.
 *
 * @example
 * ```ts
 * import { DEFAULT_SECTIONS, mockSite } from '@exponentialcms/mock';
 *
 * const site = mockSite({ sections: [...DEFAULT_SECTIONS, { id: 7, identifier: 'members', name: 'Members', anonymousRead: false }] });
 * ```
 */
export const DEFAULT_SECTIONS: MockSection[] = [
  { id: 1, identifier: 'standard', name: 'Standard' },
  { id: 2, identifier: 'users', name: 'Users', anonymousRead: false },
  { id: 3, identifier: 'media', name: 'Media' },
  { id: 6, identifier: 'restricted', name: 'Restricted', anonymousRead: false },
];

/**
 * The object state groups of the mock's site: the kernel's lock group and a review group.
 *
 * @example
 * ```ts
 * import { DEFAULT_STATE_GROUPS, mockSite } from '@exponentialcms/mock';
 *
 * const site = mockSite({ stateGroups: [...DEFAULT_STATE_GROUPS, { identifier: 'publishing', states: ['open', 'closed'] }] });
 * ```
 */
export const DEFAULT_STATE_GROUPS: MockStateGroup[] = [
  { identifier: 'ez_lock', states: ['not_locked', 'locked'] },
  { identifier: 'review', states: ['draft', 'approved', 'rejected'] },
];

/**
 * The users of a fresh installation: the anonymous user (10) and the administrator (14).
 *
 * @example
 * ```ts
 * import { DEFAULT_USERS, mockSite } from '@exponentialcms/mock';
 *
 * const site = mockSite({ users: [...DEFAULT_USERS, { id: 15, login: 'editor', name: 'Editor', sections: [1, 3] }] });
 * ```
 */
export const DEFAULT_USERS: MockUser[] = [
  { id: 10, login: null, name: 'Anonymous User', anonymous: true, canWrite: false },
  { id: 14, login: 'admin', name: 'Administrator User' },
];

/** The keys of a content input that describe the object and its location, not a field. */
const META_KEYS = new Set([
  'id', 'nodeId', 'remoteId', 'nodeRemoteId', 'sectionId', 'ownerId', 'language', 'published', 'modified', 'hidden',
  'priority', 'sortField', 'sortOrder', 'urlAlias', 'states', 'translations', 'alwaysAvailable', 'trashed', 'fields',
]);

/**
 * What a content of the builder takes: its fields by attribute identifier (or field name), friendly values allowed
 * (a string for rich text, plain or HTML; a file name or `{ fileName, width, height, alt }` for an image; a remote id
 * or an object id for a relation), and these keys of the object and its location.
 *
 * @example
 * ```ts
 * import { mockSite, type ContentInput } from '@exponentialcms/mock';
 *
 * const story: ContentInput = { title: 'Hello', intro: '<p>The first story.</p>', nodeId: 100, states: { review: 'approved' } };
 * const site = mockSite().article(story);
 * ```
 */
export interface ContentInput {
  /** The object id (default: the next free one, from 50). */
  id?: number;
  /** The node id (default: the next free one, from 60). */
  nodeId?: number;
  remoteId?: string;
  nodeRemoteId?: string;
  /** Default 1 (standard). */
  sectionId?: number;
  /** Default 14 (the administrator). */
  ownerId?: number;
  /** The main language (default: the first of the site). */
  language?: string;
  /** ISO 8601 (default: one hour after the one before, from 2026-01-01 10:00 UTC). */
  published?: string;
  modified?: string;
  hidden?: boolean;
  priority?: number;
  /** How its children are sorted by default (PATH, PUBLISHED, NAME, PRIORITY ...). */
  sortField?: string;
  sortOrder?: 'ASC' | 'DESC';
  /** Its part of the URL alias (default: from the name). */
  urlAlias?: string;
  /** Object states: { review: 'approved' }. */
  states?: Record<string, string>;
  /** Other translations: language => fields (the main language's fields fill the rest). */
  translations?: Record<string, Record<string, unknown>>;
  alwaysAvailable?: boolean;
  /** In the trash, with its location below this parent as where it was. */
  trashed?: boolean;
  /** The fields, as an alternative to giving them at the top level. */
  fields?: Record<string, unknown>;
  [field: string]: unknown;
}

/**
 * Adds the children of a content: called with a builder below its location.
 *
 * @example
 * ```ts
 * import { mockSite, type ChildrenCallback } from '@exponentialcms/mock';
 *
 * const stories: ChildrenCallback = (news) => news.article({ title: 'One' }).article({ title: 'Two' });
 * const site = mockSite().folder({ name: 'News' }, stories);
 * ```
 */
export type ChildrenCallback = (builder: ContentBuilder) => unknown;

/**
 * The options of mockSite: languages, the root folder, sections, state groups, users and the first publication time.
 *
 * @example
 * ```ts
 * import { mockSite, type MockSiteOptions } from '@exponentialcms/mock';
 *
 * const options: MockSiteOptions = { languages: ['eng-GB', 'ger-DE'], rootName: 'Start', start: '2026-03-01T08:00:00Z' };
 * const site = mockSite(options);
 * ```
 */
export interface MockSiteOptions {
  /** Content languages: codes (eng-GB) or { code, name }; the first is the main one (default eng-GB). */
  languages?: (string | MockLanguage)[];
  /** The name of the root folder at node 2 (default Home). */
  rootName?: string;
  /** The fields of the root folder besides its name. */
  root?: ContentInput;
  sections?: MockSection[];
  stateGroups?: MockStateGroup[];
  /** The users (default: the anonymous user 10 and the administrator 14). */
  users?: MockUser[];
  /** The first publication time (default 2026-01-01T10:00:00+00:00); each content is one hour later. */
  start?: string;
}

interface BuildState {
  data: MockSiteData;
  nextObject: number;
  nextNode: number;
  clock: number;
  language: string;
}

/**
 * Adds content below one location.
 *
 * @example
 * ```ts
 * import { mockSite } from '@exponentialcms/mock';
 *
 * const site = mockSite().folder({ name: 'Media' }, (media) =>
 *   media
 *     .image({ name: 'Harbour', remoteId: 'harbour', image: { fileName: 'harbour.jpg', width: 1600, height: 900 } })
 *     .content('file', { name: 'Price list' }),
 * );
 * ```
 */
export class ContentBuilder {
  constructor(
    protected readonly state: BuildState,
    protected readonly parentNodeId: number,
  ) {}

  /** A folder: name, short_name, short_description, description, show_children, tags, publish_date. */
  folder(input: ContentInput, children?: ChildrenCallback): this {
    return this.content('folder', input, children);
  }

  /** An article: title, short_title, author, intro, body, enable_comments, image (a relation: remote id or id). */
  article(input: ContentInput, children?: ChildrenCallback): this {
    return this.content('article', input, children);
  }

  /** An image: name, caption, image (`{ fileName, width, height, alt }` or a file name). */
  image(input: ContentInput, children?: ChildrenCallback): this {
    return this.content('image', input, children);
  }

  /** A user content object: first_name, last_name, signature, image (person data of a test: invent it). */
  user(input: ContentInput, children?: ChildrenCallback): this {
    return this.content('user', input, children);
  }

  /** Content of any class of the schema, by its identifier. */
  content(classIdentifier: string, input: ContentInput, children?: ChildrenCallback): this {
    const state = this.state;
    const id = input.id ?? state.nextObject++;
    if (state.data.objects.some((o) => o.id === id)) {
      throw new Error(`mockSite: the object id ${id} is taken`);
    }
    const language = input.language ?? state.language;
    const published = input.published ?? isoTime(new Date(state.clock));
    state.clock += 3_600_000;
    const fields: Record<string, unknown> = { ...(input.fields ?? {}) };
    for (const [key, value] of Object.entries(input)) {
      if (!META_KEYS.has(key)) fields[key] = value;
    }
    const translations: MockObject['versions'][number]['translations'] = { [language]: { name: '', fields } };
    for (const [code, extra] of Object.entries(input.translations ?? {})) {
      translations[code] = { name: '', fields: { ...fields, ...extra } };
    }
    const object: MockObject = {
      id,
      remoteId: input.remoteId ?? `mock-object-${id}`,
      classIdentifier,
      sectionId: input.sectionId ?? 1,
      ownerId: input.ownerId ?? 14,
      mainLanguage: language,
      alwaysAvailable: input.alwaysAvailable ?? true,
      published,
      modified: input.modified ?? published,
      currentVersion: 1,
      versions: [{ version: 1, status: 'published', language, creatorId: input.ownerId ?? 14, created: published, translations }],
      states: { ez_lock: 'not_locked', ...(input.states ?? {}) },
      trash: null,
    };
    state.data.objects.push(object);
    const nodeId = input.nodeId ?? state.nextNode++;
    if (state.data.nodes.some((n) => n.id === nodeId)) {
      throw new Error(`mockSite: the node id ${nodeId} is taken`);
    }
    if (input.trashed) {
      object.trash = { parentNodeId: this.parentNodeId, nodeId, remoteId: input.nodeRemoteId ?? `mock-node-${nodeId}` };
      if (children) throw new Error('mockSite: content in the trash has no children');
      return this;
    }
    const node: MockNode = {
      id: nodeId,
      remoteId: input.nodeRemoteId ?? `mock-node-${nodeId}`,
      parentId: this.parentNodeId,
      objectId: id,
      priority: input.priority ?? 0,
      hidden: input.hidden ?? false,
      sortField: input.sortField ?? 'PATH',
      sortOrder: input.sortOrder ?? 'ASC',
      segment: input.urlAlias ?? '',
    };
    state.data.nodes.push(node);
    if (children) children(new ContentBuilder(state, nodeId));
    return this;
  }
}

/**
 * The whole site: content below the root, and tags.
 *
 * @example
 * ```ts
 * import { createMockServer, mockSite } from '@exponentialcms/mock';
 *
 * const site = mockSite()
 *   .tag('travel')
 *   .layout({ id: 29, identifier: 'home', zones: [{ identifier: 'main', blocks: [{ id: 1, definition: 'title', parameters: { title: 'Welcome' } }] }] }, ['']);
 * const mock = createMockServer({ site: site.build() });
 * ```
 */
export class SiteBuilder extends ContentBuilder {
  /** A tag (eztags): its keyword, and optionally its id, parent and remote id. */
  tag(keyword: string, options: { id?: number; parentId?: number; remoteId?: string; mainTagId?: number; translations?: Record<string, string> } = {}): this {
    const tags = this.state.data.tags;
    const id = options.id ?? Math.max(0, ...tags.map((t) => t.id)) + 1;
    const tag: MockTag = { id, keyword, parentId: options.parentId ?? 0, remoteId: options.remoteId ?? `mock-tag-${id}`, mainTagId: options.mainTagId ?? 0 };
    if (options.translations) tag.translations = options.translations;
    tags.push(tag);
    return this;
  }

  /**
   * A published layout of the page builder (explayouts), and the pages it is given to: an URL alias ('' is the front
   * page), or `{ urlAlias, subtree: true }` for a page and every page below it.
   *
   *   mockSite().layout({ id: 29, identifier: 'home', zones: [{ identifier: 'main', blocks: [{ id: 1, definition: 'title', parameters: { title: 'Welcome' } }] }] }, [''])
   */
  layout(layout: MockLayout, rules: (string | { urlAlias: string; subtree?: boolean })[] = []): this {
    const layouts = (this.state.data.layouts ??= []);
    if (layouts.some((l) => l.id === layout.id || l.identifier === layout.identifier)) {
      throw new Error(`mockSite: the layout ${layout.id} (${layout.identifier}) is taken`);
    }
    layouts.push(structuredClone(layout));
    const list = (this.state.data.layoutRules ??= []);
    for (const rule of rules) {
      list.push(typeof rule === 'string' ? { urlAlias: rule, layoutId: layout.id } : { urlAlias: rule.urlAlias, layoutId: layout.id, ...(rule.subtree ? { subtree: true } : {}) });
    }
    return this;
  }

  /** The site data, ready for createMockServer({ site }). */
  build(): MockSiteData {
    return structuredClone(this.state.data);
  }
}

/**
 * A small ready-made site for examples and quick tests (eng-GB and ger-DE):
 *
 *   Home (node 2) > News (60, its children newest first) > Hello world (61), Second story (62)
 *                 > About (63, translated: Über uns)
 *                 > Media (64) > Harbour (65, an image, remote id harbour)
 *
 * and three layouts: "Header / Footer" (2, shared: zones header and footer), "Home" (29, the front page: its header
 * and footer zones linked to the shared layout, a title, a manual list of both stories and a two-column container in
 * main) and "Section" (30, News and every page below it: a linked header, a dynamic list).
 *
 *   const mock = createMockServer({ site: exampleSite() });
 *
 * @example
 * ```ts
 * import { createMockServer, exampleSite } from '@exponentialcms/mock';
 *
 * const mock = createMockServer({ site: exampleSite() });
 * ```
 */
export function exampleSite(): SiteBuilder {
  return exampleContent()
    .layout({
      id: 2,
      identifier: 'header_footer',
      name: 'Header / Footer',
      type: 'layout_header_footer',
      shared: true,
      modified: '2026-01-01T09:00:00Z',
      zones: [
        { identifier: 'header', blocks: [{ id: 1, definition: 'html', name: 'Brand', parameters: { content: '<strong>Example</strong>' } }] },
        { identifier: 'footer', blocks: [{ id: 2, definition: 'text', name: 'Imprint', parameters: { content: 'Example Ltd., Harbour Road 1' } }] },
      ],
    })
    .layout(
      {
        id: 29,
        identifier: 'home',
        name: 'Home',
        type: 'layout_1',
        modified: '2026-01-02T09:00:00Z',
        zones: [
          { identifier: 'header', linkedLayoutId: 2, linkedZone: 'header' },
          {
            identifier: 'main',
            blocks: [
              { id: 10, definition: 'title', name: 'Welcome', parameters: { title: 'Welcome to the harbour', use_link: '0' } },
              { id: 11, definition: 'list', viewType: 'grid', itemViewType: 'standard', name: 'Stories', parameters: { title: 'Latest stories' }, collection: { type: 'manual', nodeIds: [61, 62] } },
              {
                id: 12,
                definition: 'two_columns',
                viewType: 'two_columns_50_50',
                name: 'Columns',
                children: [
                  { id: 13, definition: 'text', placeholder: 'left', parameters: { content: 'Left column' } },
                  { id: 14, definition: 'single', placeholder: 'right', parameters: { node_id: '63' }, collection: { type: 'manual', nodeIds: [63] } },
                ],
              },
            ],
          },
          { identifier: 'footer', linkedLayoutId: 2, linkedZone: 'footer' },
        ],
      },
      [''],
    )
    .layout(
      {
        id: 30,
        identifier: 'section',
        name: 'Section',
        type: 'layout_2',
        modified: '2026-01-03T09:00:00Z',
        zones: [
          { identifier: 'header', linkedLayoutId: 2, linkedZone: 'header' },
          { identifier: 'main', blocks: [{ id: 20, definition: 'list', viewType: 'list', parameters: { title: 'More' }, collection: { type: 'dynamic' } }] },
        ],
      },
      [{ urlAlias: 'news', subtree: true }],
    );
}

function exampleContent(): SiteBuilder {
  return mockSite({ languages: ['eng-GB', 'ger-DE'] })
    .folder({ name: 'News', sortField: 'PUBLISHED', sortOrder: 'DESC', short_description: 'What happens, and why.' }, (news) =>
      news
        .article({ title: 'Hello world', intro: 'The first story of the site.', body: '<p>A story with <strong>markup</strong> and <a href="https://www.example.com/">a link</a>.</p>', image: 'harbour', remoteId: 'hello-world' })
        .article({ title: 'Second story', intro: 'Bread and pasta from the market.', body: 'Plain text.\n\nA second paragraph.' }),
    )
    .folder({ name: 'About', short_description: 'Who we are.', translations: { 'ger-DE': { name: 'Über uns', short_description: 'Wer wir sind.' } } })
    .folder({ name: 'Media' }, (media) =>
      media.image({ name: 'Harbour', remoteId: 'harbour', caption: 'The harbour at dawn.', image: { fileName: 'harbour.jpg', width: 1600, height: 1200, alt: 'Boats in the harbour' } }),
    );
}

/**
 * Starts a site: the top node 1 and the root folder (object 1 at node 2); add content with its methods:
 *
 *   const site = mockSite({ languages: ['eng-GB', 'ger-DE'] }).folder({ name: 'News' }, (news) => news.article({ title: 'Hello' }));
 *
 * @example
 * ```ts
 * import { createMockServer, mockSite } from '@exponentialcms/mock';
 *
 * const site = mockSite({ languages: ['eng-GB', 'ger-DE'] }).folder({ name: 'News' }, (news) =>
 *   news.article({ title: 'Hello', translations: { 'ger-DE': { title: 'Hallo' } } }),
 * );
 * const mock = createMockServer({ site });
 * ```
 */
export function mockSite(options: MockSiteOptions = {}): SiteBuilder {
  const languages = (options.languages ?? ['eng-GB']).map((l) => (typeof l === 'string' ? { code: l, name: LANGUAGE_NAMES[l] ?? l } : l));
  const main = languages[0]?.code ?? 'eng-GB';
  const start = Date.parse(options.start ?? '2026-01-01T10:00:00Z');
  const data: MockSiteData = {
    languages,
    sections: structuredClone(options.sections ?? DEFAULT_SECTIONS),
    stateGroups: structuredClone(options.stateGroups ?? DEFAULT_STATE_GROUPS),
    users: structuredClone(options.users ?? DEFAULT_USERS),
    objects: [],
    nodes: [{ id: 1, remoteId: '629709ba256fe317c3ddcee35453a96a', parentId: 0, objectId: 0, priority: 0, hidden: false, sortField: 'PATH', sortOrder: 'ASC', segment: '' }],
    tags: [],
  };
  const state: BuildState = { data, nextObject: 50, nextNode: 60, clock: start, language: main };
  const top = new ContentBuilder(state, 1);
  top.folder({ id: 1, nodeId: 2, remoteId: 'f5c88a2209584891056f987fd965b0ba', nodeRemoteId: 'f3e90596361e31d496d4026eb624c983', name: options.rootName ?? 'Home', ...(options.root ?? {}) });
  return new SiteBuilder(state, 2);
}
