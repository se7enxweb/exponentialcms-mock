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
}
