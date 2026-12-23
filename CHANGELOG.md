# Changelog

## Unreleased

- Fixed: `introspection` defaults to `'enabled'`, as the kernel's `graphql.ini [GraphQLSettings] Introspection`
  does since 6.0.15: `contentClasses` and `__schema` answer an anonymous request. `introspection: 'signed-in'` keeps
  the former behaviour. The live contract test found the mock refusing what the real site answers.

## 1.0.4 (2026-12-10)

- Fixed: The declarations type-check in projects with `skipLibCheck: false`. `MockServer.faults` is typed by the new
  exported interface `MockFaults<Self>` (`faults: MockFaults<this>`); 1.0.3 wrote its type as an object type literal
  with `this` in it, which TypeScript cannot read back (TS2526 in `dist/esm/server.d.ts` and `dist/cjs/server.d.ts`).
  Calls still return the mock itself, a subclass included. The release gates now type-check every packed declaration
  file with `skipLibCheck: false`.
- Published from GitHub-hosted CI with an npm provenance attestation.

## 1.0.3 (2026-12-10)

- Fixed: Wish list items carry `count`, as the kernel answers them (`ezwishlist` `item_count`, 1 when an item is
  added) and as the reference OpenAPI document of @exponentialcms/api requires (`CommerceWishlistItem.count`). The
  contract test of @exponentialcms/commerce found it missing.
- Published without an npm provenance attestation: the publish token stages versions only and GitHub-hosted CI was
  stalled, so with the owner's approval it was packed from the tag v1.0.3 and staged from the build host
  (`npm stage publish --provenance=false`).

## 1.0.2 (2026-12-09)

The first release on npm. The GitHub tag v1.0.0 marks an earlier state of this work and was never published
to npm; everything since the start of the package is listed here.

- Added: Events carry `purgeTags` as the kernel computes them (`c`, `l`, the parents' `pl`/`l`/`p`, `p` of every node of
  the paths, `dq`; `ez-all` for a clear; a package's own tags), in the webhook body and on the subscription field
  `ContentEvent.purgeTags`; `purgeTags(event)` is exported. The webhook body has the kernel's fields in its order
  (`migration` and `objectIds` always, `data` only for a package's kind or a clear). The development pin of
  @exponentialcms/client follows its main branch (378605d).
- Added: `docs/api-reference.md`, generated from the TSDoc of every export (`npm run docs:api`); every export has a
  summary and a type-checked example, and `npm run docs:check` (run in CI) type-checks every TypeScript block of the
  README, the guide and the reference against the built package.
- Updated: the README follows the SDK's standard (install, quick start, API reference, configuration, errors, runtime
  compatibility, security, related packages) and says plainly that the mock is a test and development tool, never a
  production server, and what it does not emulate.
- Updated: the feature sets `forms`, `commerce` and `notifications` are described as what they are now: part of
  Exponential 6.0.15 or later, switched on per siteaccess with `rest.ini [ApiOperationSettings]
  EnabledSetList[]=<set>`, instead of naming the kernel pull requests that brought them (README, guide, source
  comments, the default schema and a test name). The mock's operations and problem codes were checked against the
  kernel's main branch and match.
- Updated: the release gates of the shared CI are blocking for this package.
- Removed: the export `./schema/default.graphql`. A subpath to a non-JavaScript file resolves in no module system
  and fails the type check of the package (Are the types wrong?); `DEFAULT_SCHEMA` is the same text, and the file still
  ships in the package as `schema/default.graphql`.
- Updated: The license expression is `MIT OR LGPL-2.1-or-later OR GPL-2.0-or-later`, in that order everywhere.
  LICENSING.md explains the choice, the texts are in the root (LICENSE-*) and in LICENSES/ with REUSE.toml, so
  GitHub and npm both detect the licenses.
- Added: CONTRIBUTING.md, and the release workflow: a tag `v<version>` on main publishes the package to npm with
  provenance after the release gates (metadata, license, docs, npm pack contents, publint, Are the types wrong?).
- Updated: the HTTP server of `startMockServer` takes PUT, PATCH and DELETE (the REST operations of the API contract,
  `commerceBasketUpdate`, `commerceBasketRemove` ...); OPTIONS names them in `Allow`.
- Added: the feature set `commerce` of the API contract (kernel PRs #420 and #422), option `commerce`: products and
  one product with prices and options, the basket of an anonymous client by a signed token in `X-Exponential-Basket`
  or of the signed-in user (a token sent along is merged and gone), add, update and remove lines, checkout start,
  confirm (`placed`, or `payment` with the gateway's https address) and cancel, the customer's own completed orders,
  the wish list, below `/api/content/v1/commerce`. Every refusal is the kernel's problem document in the kernel's
  order (policy, key scope, the input schema with `errors[]`, then `basket_token_invalid`, `basket_token_required`,
  `basket_gone`, `checkout_running`, `basket_empty`, `no_checkout`, `sign_in_required`). The catalogue falls back to
  the option `shop`; `mock.commerceOrders()` and `mock.completeCommercePayment(orderId)` read the orders and play the
  gateway's callback.
- Added: the kind `notification.created` (enum value `notification_created`) of the feature set notifications, as
  se7enxweb/exponential#441 declares it: recipient-only, fields `id`, `type`, `source`, `reference`;
  `mock.notify(userId, notification)` adds one. The recipient is never a field of the event, and an event of a
  recipient kind without exactly one recipient is refused.
- Added: recipient-only events: an event with `recipients` (user ids) reaches only the subscribers signed in as one of
  those users on `/api/graphql/subscribe`, never an anonymous one, and no webhook carries it.
- Added: `mock.forms.refuseNext` (field identifiers): the next `formsSubmit` refuses those fields with 422
  `unknown_field`, as the site does for a field hidden after an app read the form, so an app's handling of that
  answer can be tested end to end.
- Updated: `formsSubmit` refuses a value for any field the definition does not offer, a collector graphql.ini hides
  (a recipient address) too, with 422 `unknown_field` and `errors[]` (`field`, `message`, never the value), before
  anything is stored or mailed, as the kernel does since se7enxweb/exponential#419 was fixed.
- Added: the feature set `forms` of the API contract (kernel PR #419), option `forms`: `formsDefinition` (the
  collector fields graphql.ini does not hide, the JSON Schema of a submission, `anonymous`, `handling`,
  `apiSubmittable`), `formsSubmit` (the kernel's order of refusals as problem documents: 404 `not_found`, 409
  `not_api_submittable` when a required field is hidden, 401, 422 `invalid` with `errors[]` and never a value, 409
  `already_submitted`, 403 for keys without `edit`, 429 `rate_limited`) and `formsSubmissions`, below
  `/api/content/v1/forms/forms/{nodeId}`. `mock.forms.hiddenFields` can be changed in a test.
- Added: an external OpenID Connect provider below `/oidc` (option `oidc`: `clients`, `users` with `sub`, `email`,
  `name`; issuer `<mock url>/oidc`): the discovery document, the JWKS (one RS256 key with a kid), a login form at
  `authorize` (scope `openid` required, PKCE S256 when a challenge is sent, a public client needs it), the code grant
  at `token` (client_secret_post or _basic, codes single use) with an RS256 id_token that carries `iss`, `aud`, `sub`,
  `exp`, `iat`, `auth_time` and the request's `nonce`, `userinfo` and `revoke`. `mock.oidc.faultNextIdToken(kind)`
  makes the next id_token wrong on purpose (`signature`: signed by a key the JWKS does not publish; `nonce`,
  `audience`, `issuer`: another value; `expired`), so an app's refusal of each can be tested end to end;
  `mock.oidc.issued` lists the tokens given out.
- Added: social sign-in in the OAuth server of the mock (option `oauth.social`, provider key -> login): the page
  `/user2fa/oauth/<provider>?RedirectURI=<path>` of sevenx_authentication_2fa signs that user in to a site session
  and goes on to the path (paths of the site only); the authorization view answers a signed-in browser with a code
  without its form. An unknown provider answers 404.
- Added: the shop over the API, proposed kernel pieces (not in Exponential 6.0.15; the design is in
  @exponentialcms/commerce, docs/design.md), switched on by the option `shop` of `createMockServer` (the schema
  gains the shop types only then): `Money` in minor units; `productPrice` and `productPrices` with VAT per country
  in the rule order of the kernel's VAT handler, discounts per user, company price lists and prices per currency;
  baskets (`basketCreate` answers an anonymous caller a 256-bit token once, kept hashed; `basketAddItem`,
  `basketUpdateItem`, `basketRemoveItem`, `basketSetCountry`, `basketSetCurrency`, `basketSetShipping`,
  `basketMerge`, `shippingMethods`), open to anonymous callers like `anonymousMutationFields()`; no field takes a
  price; `checkout` re-prices for the delivery country and refuses a changed total (`BAD_USER_INPUT`, `reason:
  PRICE_CHANGED`, `extensions.totalGross`), one idempotency key placing one order; `myOrders`, `order` (`NOT_FOUND`
  unless the buyer, an approver of the buyer's company or a shop administrator), `orderByReceipt`; companies with
  roles, approval above a limit (`orderApprove`, never by the buyer) and quotes (`quoteRequest`,
  `mock.offerQuote()`, `quoteAccept`); new anonymous baskets limited per caller. `mock.shopOrders()` reads the
  stored orders; `SHOP_SCHEMA` and `SHOP_ANONYMOUS_MUTATION_FIELDS` are exported. A gone basket answers `reason:
  BASKET_NOT_FOUND` (items and content a plain `NOT_FOUND`); duplicate option fields are refused; approval fails
  closed in a currency without a limit; quotes are accepted once, keep their quantities and expire until checkout; a
  replayed checkout answers its original payment step.
- Added: information collection over the API, a proposed kernel piece (not in Exponential 6.0.15; the design is in
  @exponentialcms/forms, docs/design.md): the mutation `submitCollection(contentId, fields, language, honeypot,
  captchaToken, idempotencyKey)`, open to anonymous callers without `anonymousMutations` when it is the only root
  field; every collector validated by its datatype's rule before anything is stored (`BAD_USER_INPUT` with
  `extensions.fieldErrors` of field and code, never a value); `NOT_FOUND` for content the caller may not read;
  limits per caller and per object (`RATE_LIMITED` with `extensions.retryAfter`); the honeypot answered
  `COLLECTED` with nothing stored; captcha; `multiple`, `unique` and `overwrite`; an anonymous caller never
  learns a collection id. Options `collections` of `createMockServer`, `mock.collections()` to read what was
  stored, `validateCollectedValue()` and `ANONYMOUS_MUTATION_FIELDS`. The limits count a caller by its socket address;
  `X-Forwarded-For` only from `collections.trustedProxies` or a key with the scope `collect:proxy`
  (`mock.handle(request, { address })`, `startMockServer` passes the socket's). Range messages, posted numbers with
  spaces, years 1 to 99 and the 65535-character cap as the kernel and the proposed piece have them.
- Added: `ContentClassField.informationCollector` and `ContentClassField.constraints` (`maxLength`, `minValue`,
  `maxValue`, `multiple`, `defaultValue`) in `contentClasses`, read from a summary too (proposed kernel pieces).
- Added: the stock class `feedback_form` in the default schema (without `recipient`, which a site hides with
  `HiddenFieldList[]`), its collectors known without a summary.
- Updated: `MockApiError` takes more `extensions` beside the code.
- Added: `RichText.links` (the type `RichTextLink` of Exponential 6.0.15) in the default schema and the resolvers:
  every link of the stored XML with `urlId`, `url`, `nodeId`, `objectId`, the remote ids, `href` and `anchor`,
  resolved as the kernel resolves it with the user's rights, the purge tags of the linked locations in the answer
  (and `l<node>` / `c<object>` of ids that did not resolve), `//host` refused, at most 500 links resolved per field.
  `RichText.html` names no tags of linked locations, as the kernel's does not.
- Updated: rich text links are stored as the kernel stores them: an external address in the URL table (`urls` of the
  site data, `MockUrl`, `mock.store.urlId()` / `url()`) named by `url_id`, content by `node_id` / `object_id`
  (`eznode://` and `ezobject://` in HTML), an anchor by `anchor_name`; a script address keeps its text only. The old
  fixture form `<link url="...">` is converted on load and in `RAW` mutations. `RichText.html` links the resolved
  addresses.

- Added: `createMockServer()`: Exponential's GraphQL API in memory, real GraphQL execution (graphql-js) against the
  schema of a site, with `fetch` for `createClient({ fetch })` (no network) and `handle(request)` for Web Requests.
- Added: `startMockServer()`: the same over node:http on `/api/graphql` and `/api/graphql/subscribe`.
- Added: The default schema (`schema/default.graphql`, `DEFAULT_SCHEMA`): the root queries, mutations and
  subscriptions, the interface Content, Location, lists with cursors, search with facets, the value types of the core
  datatypes, users, siteaccesses, languages, the class summary, preview tokens, and the classes folder, article,
  image and user, with the names and argument types of a real site's schema. A site's own schema loads as it is.
- Added: `mockSite()` and `exampleSite()`: a content tree written as code, with predictable ids, URL aliases, languages
  and translations, sections, object states, hidden locations, the trash and tags.
- Added: `generateContent()`: deterministic content for every class of a summary, with values per datatype.
- Added: The kernel's rules: lookups by id, remote id, path and URL alias, lists by offset or cursor with depth,
  classes and sorting, search by words and filters, languages and fallbacks, rights by section and hidden locations,
  introspection, depth and complexity limits, and the error codes with request ids.
- Added: Every mutation, with drafts, versions, preview tokens, uploads, the trash and restore, sections and object
  states, the checks of anonymous requests, scopes and rights, and workflows that hold or cancel a publish.
- Added: The headers of a real site: `X-Exponential-Cache-Tags` from what an answer shows, `X-GraphQL-Schema`,
  `X-Request-Id`, `Cache-Control` and the rate limit headers; API keys and tokens with scopes and siteaccesses.
- Added: Persisted queries by name and SHA-256 (GET and POST), Apollo's automatic persisted queries and
  persisted-only mode.
- Added: Faults for testing clients: server errors, 429 with Retry-After, the request shield's challenge, network
  errors, timeouts and delays.
- Added: The event journal of every mutation, subscriptions over SSE with Last-Event-ID, and webhooks signed as the
  kernel signs them, to a URL or to a route handler.
- Added: The request log, `reset()` and assertions (`assertRequested`, `assertNotRequested`, `assertEvents`).
- Added: The response cache of persisted queries (`X-GraphQL-Cache`, `ETag`, `304`, the documented `Cache-Control`),
  subscription limits (`SUBSCRIPTION_LIMIT`), the stream's maximum duration and idle timeout, a body size limit (413),
  and memory bounds for long test runs.
- Updated: Multipart file paths reach only the request's own variables, never a prototype; the HTTP server builds
  requests on its own address, refuses other methods (405) and bad targets (400), and brackets IPv6 hosts in `url`.
- Updated: Rate limit headers on every answer, refusals included, which count too; an API key in the address is
  refused; `reset()` restores keys and persisted queries and closes subscriptions at once; webhooks are signed with
  node:crypto, so `@exponentialcms/client` is an optional peer.
- Added: The layouts of the page builder: `.layout()` of the site builder (zones, linked zones, blocks, parameters,
  manual and dynamic collections, containers, rules by URL alias and subtree), the root query `layout` and
  `Location.layout` as the kernel answers them, in the default schema; `exampleSite()` has three layouts.
- Added: A contract test that compares the answers of a real site and of the mock (`npm run test:contract` with
  `EXPONENTIAL_CONTRACT_URL`), and one that loads a site's own schema (`EXPONENTIAL_SITE_SDL`).
