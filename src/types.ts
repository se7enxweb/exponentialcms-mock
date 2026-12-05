/**
 * The data of a mock site: plain JSON, so a site can be built once, stored as a file, cloned and reset. Field values
 * are kept in a form per datatype (see values.ts); the fixture builder and the generator write them.
 */

export interface MockLanguage {
  /** eng-GB, ger-DE ... */
  code: string;
  name: string;
}

export interface MockSection {
  id: number;
  identifier: string;
  name: string;
  /** The role Anonymous may read content of this section (default true). */
  anonymousRead?: boolean;
}

export interface MockStateGroup {
  /** The group identifier (review); groups starting with `ez` are the kernel's and are not set by setObjectStates. */
  identifier: string;
  /** Its states; the first is the default. */
  states: string[];
}

export interface MockUser {
  id: number;
  login: string | null;
  name: string;
  /** The anonymous user. */
  anonymous?: boolean;
  /** May change content it can read (default true for signed-in users): false answers FORBIDDEN. */
  canWrite?: boolean;
  /** Reads hidden locations (default false, as the kernel's ShowHiddenNodes). */
  showHidden?: boolean;
  /** Only content of these sections may be read (default: every section; the anonymous user: anonymousRead). */
  sections?: number[];
}

export interface MockTranslation {
  /** The name of the object in this translation. */
  name: string;
  /** Attribute identifier => value. */
  fields: Record<string, unknown>;
}

export interface MockVersion {
  version: number;
  status: 'draft' | 'published' | 'archived';
  /** The language the version was written in. */
  language: string;
  creatorId: number;
  /** ISO 8601. */
  created: string;
  translations: Record<string, MockTranslation>;
  /** A first version of new content: the node it is published below. */
  parentNodeId?: number;
}

export interface MockObject {
  id: number;
  remoteId: string;
  classIdentifier: string;
  sectionId: number;
  ownerId: number;
  mainLanguage: string;
  /** Shown in a siteaccess without its languages, in the main language (default true). */
  alwaysAvailable: boolean;
  /** ISO 8601; null while never published. */
  published: string | null;
  modified: string | null;
  /** The published version (0: never published). */
  currentVersion: number;
  versions: MockVersion[];
  /** Object states: group identifier => state identifier. */
  states: Record<string, string>;
  /** In the trash: where it was. */
  trash: { parentNodeId: number; nodeId: number; remoteId: string } | null;
}

export interface MockNode {
  id: number;
  remoteId: string;
  /** 0 for the top node 1. */
  parentId: number;
  /** 0 for the top node 1, which has no content. */
  objectId: number;
  priority: number;
  hidden: boolean;
  /** How its children are sorted by default. */
  sortField: string;
  sortOrder: 'ASC' | 'DESC';
  /** Its part of the URL alias. */
  segment: string;
}

/** An external address of rich text links (an entry of the kernel's table ezurl): `<link url_id="id">` names it. */
export interface MockUrl {
  id: number;
  url: string;
}

export interface MockTag {
  id: number;
  keyword: string;
  /** 0: a top tag. */
  parentId: number;
  remoteId: string;
  /** The tag this one is a synonym of (0: none). */
  mainTagId: number;
  /** Keywords per language (the main keyword is `keyword`). */
  translations?: Record<string, string>;
  /** ISO 8601. */
  modified?: string;
}

/** The content of a mock site. */
export interface MockSiteData {
  languages: MockLanguage[];
  sections: MockSection[];
  stateGroups: MockStateGroup[];
  users: MockUser[];
  objects: MockObject[];
  nodes: MockNode[];
  tags: MockTag[];
  /** The external addresses rich text links name by url_id (the kernel's table ezurl); filled from the links of the fixtures. */
  urls?: MockUrl[];
  /** The published layouts of the page builder (explayouts). */
  layouts?: MockLayout[];
  /** Which page gets which layout (the rules of explayouts). */
  layoutRules?: MockLayoutRule[];
}

/** A block of a layout zone (explayouts_block), with its parameters, its collection and the blocks in it. */
export interface MockLayoutBlock {
  id: number;
  /** The block definition: list, title, html, two_columns ... */
  definition: string;
  viewType?: string;
  itemViewType?: string;
  name?: string;
  /** Its stored position in its zone or container (default: the order given). */
  position?: number;
  /** The placeholder of its parent container (left, right, main). */
  placeholder?: string;
  /** Its parameters by name, as stored (strings). */
  parameters?: Record<string, string>;
  /** Its collection: manual (the node ids placed by hand, in order) or dynamic (no items; the query runs at render). */
  collection?: { type: 'manual' | 'dynamic'; nodeIds?: number[] };
  /** The blocks inside it (a container). */
  children?: MockLayoutBlock[];
}

/**
 * A zone of a layout; with both linkedLayoutId and linkedZone it shows the blocks of the zone at the end of that link
 * chain (normally a zone of a shared layout) instead of its own.
 */
export interface MockLayoutZone {
  identifier: string;
  linkedLayoutId?: number;
  linkedZone?: string;
  blocks?: MockLayoutBlock[];
}

/** A published layout (explayouts_layout). */
export interface MockLayout {
  id: number;
  identifier: string;
  name?: string;
  /** The layout type (explayouts.ini [LayoutType_*]). */
  type?: string;
  /** Its zones are linked into other layouts (a header, a footer). */
  shared?: boolean;
  /** The group of its layout type: a layout of the group admin is never answered (default site). */
  group?: 'site' | 'mail' | 'admin';
  /** ISO 8601. */
  modified?: string;
  zones: MockLayoutZone[];
}

/**
 * A rule that gives a page a layout: the URL alias of the page ('' is the front page), and with subtree also every page
 * below it. The most specific rule wins: an exact one before a subtree one, a longer alias before a shorter one.
 */
export interface MockLayoutRule {
  urlAlias: string;
  subtree?: boolean;
  layoutId: number;
}

/** A siteaccess of the mock: what X-Siteaccess names. */
export interface MockSiteaccess {
  name: string;
  /** Its languages, the first preferred (default: the first language of the site). */
  languages?: string[];
  /** The node its URL aliases start at (default 2). */
  rootNodeId?: number;
  /** The scheme and host of its addresses (default: the server's baseUrl). */
  baseUrl?: string;
  /** The API answers in this siteaccess (default true; false: 404 DISABLED). */
  enabled?: boolean;
  /** Mutations are on (default: the server's option). */
  mutations?: boolean;
}

/** An API key or an OAuth token the mock accepts in `Authorization: Bearer ...`. */
export interface MockKey {
  /** The token: expk_... is a personal API key (signedInBy apikey); anything else an OAuth token (token). */
  key: string;
  /** Default ['graphql:read']; mutations need graphql:write too. */
  scopes?: string[];
  /** Only these siteaccesses (default: every one); another answers 401. */
  siteaccesses?: string[];
  /** A public read key: graphql:read only, never writes, its own rate limit. */
  public?: boolean;
  /** The user it signs in as: an id of the site's users (default 14, the administrator). */
  userId?: number;
}

/** An event of the journal, as webhooks and subscriptions carry it. */
export interface MockEvent {
  id: string;
  event: string;
  time: string;
  objectId: number | null;
  remoteId: string | null;
  version: number | null;
  classIdentifier: string | null;
  name: string | null;
  language: string | null;
  languages: string[];
  nodeIds: number[];
  mainNodeId: number | null;
  parentNodeIds: number[];
  oldParentNodeId: number | null;
  newParentNodeId: number | null;
  mutation: string | null;
  migration: string | null;
  objectIds: number[];
  /** The fields of an event of a package (empty for the kernel's kinds). */
  data: Record<string, unknown>;
  /** The position in the journal (the SSE event id is `1.<seq>`). */
  seq: number;
  /** The section of the content when it happened, for the rights of subscribers. */
  sectionId: number | null;
  /**
   * Recipient-only: the users (ids) who alone hear the event on /api/graphql/subscribe (a notification for them, the
   * state of their own basket ...). Empty: everybody who may read the content. An anonymous subscriber never hears a
   * recipient-only event, a key's user only when listed, and webhooks never carry one.
   */
  recipients: number[];
}
