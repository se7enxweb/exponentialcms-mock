/**
 * @exponentialcms/mock: an in-memory mock of Exponential's GraphQL API for unit and end-to-end tests.
 *
 *   import { createClient } from '@exponentialcms/client';
 *   import { createMockServer, mockSite } from '@exponentialcms/mock';
 *
 *   const mock = createMockServer({ site: mockSite().folder({ name: 'News' }, (news) => news.article({ title: 'Hello' })) });
 *   const client = createClient({ url: 'https://www.example.com', fetch: mock.fetch });
 *   const data = await client.request('{ node(urlAlias: "news") { name children { nodes { name } } } }');
 */

export { createMockServer, MockServer } from './server.js';
export type { FaultOptions, MockFaults, MockLimits, MockRateLimits, MockRequestRecord, MockServerOptions, RequestMatch } from './server.js';
export { startMockServer } from './http.js';
export type { RunningMockServer, StartMockServerOptions } from './http.js';
export { exampleSite, mockSite, ContentBuilder, SiteBuilder, DEFAULT_SECTIONS, DEFAULT_STATE_GROUPS, DEFAULT_USERS, LANGUAGE_NAMES } from './site.js';
export type { ChildrenCallback, ContentInput, MockSiteOptions } from './site.js';
export { generateContent } from './generate.js';
export type { GenerateOptions } from './generate.js';
export { classesFromSchema, classesFromSummary } from './classes.js';
export type { ClassFieldInfo, ClassInfo, FieldConstraints } from './classes.js';
export { DEFAULT_SCHEMA } from './default-schema.js';
export { ANONYMOUS_MUTATION_FIELDS, validateCollectedValue } from './collections.js';
export type { MockCollection, MockCollectionOptions, MockCollectionUserData, MockFieldError } from './collections.js';
export { FORMS_SUPPORTED_DATATYPES, submissionSchema } from './forms.js';
export type { MockFormFieldSpec, MockFormsOptions, MockFormsSettings } from './forms.js';
export { COMMERCE_OPERATION_COUNT } from './commerce.js';
export type { MockCommerceOptions, MockCommerceOrder, MockCommerceSettings } from './commerce.js';
export { SHOP_ANONYMOUS_MUTATION_FIELDS, SHOP_SCHEMA } from './shop.js';
export type { MockCompany, MockCompanyRole, MockOrder, MockProduct, MockShippingMethod, MockShopOptions } from './shop.js';
export { MockOAuthServer } from './oauth.js';
export type { MockOAuthClient, MockOAuthOptions, MockOAuthUser } from './oauth.js';
export { MockOidcProvider, OIDC_PREFIX } from './oidc.js';
export type { MockIdTokenFault, MockOidcClient, MockOidcOptions, MockOidcUser } from './oidc.js';
export { ERROR_CODES, MockApiError } from './errors.js';
export type { ErrorCode, ErrorEntry } from './errors.js';
export { KERNEL_KINDS, purgeTags, RECIPIENT_KINDS, webhookBody } from './journal.js';
export type { DeliverOptions, EventInput, NotificationCreated, WebhookDelivery, WebhookHandler } from './journal.js';
export type { MockResolver, MockResolvers } from './resolvers.js';
export type { ContentRef, MockContext } from './context.js';
export { MockStore } from './store.js';
export type {
  MockEvent,
  MockKey,
  MockLanguage,
  MockLayout,
  MockLayoutBlock,
  MockLayoutRule,
  MockLayoutZone,
  MockNode,
  MockObject,
  MockSection,
  MockSiteaccess,
  MockSiteData,
  MockStateGroup,
  MockTag,
  MockTranslation,
  MockUrl,
  MockUser,
  MockVersion,
} from './types.js';
