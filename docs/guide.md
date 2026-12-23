# Guide: testing with @exponentialcms/mock

## Setup

```ts
import { createClient, apiKey } from '@exponentialcms/client';
import { createMockServer, exampleSite } from '@exponentialcms/mock';

const mock = createMockServer({
  site: exampleSite(),
  keys: [
    { key: 'expk_reader', scopes: ['graphql:read'] },
    { key: 'expk_writer', scopes: ['graphql:read', 'graphql:write'] },
  ],
});
const anonymous = createClient({ url: 'https://www.example.com', fetch: mock.fetch });
const editor = createClient({ url: 'https://www.example.com', fetch: mock.fetch, auth: apiKey('expk_writer') });
```

Call `mock.reset()` between tests (in `beforeEach`): the site goes back to what was given, and the journal, the
request log, the faults, the rate counters and the automatic persisted queries are emptied.

## The site

### Writing it as code

```ts
import { mockSite } from '@exponentialcms/mock';

const site = mockSite({ languages: ['eng-GB', 'ger-DE'], rootName: 'Home' })
  .folder({ name: 'News', sortField: 'PUBLISHED', sortOrder: 'DESC' }, (news) =>
    news
      .article({ title: 'Hello', intro: 'The first story.', body: '<p>With <strong>HTML</strong>.</p>', image: 'harbour' })
      .article({ title: 'Hidden story', hidden: true }),
  )
  .folder({ name: 'About', translations: { 'ger-DE': { name: 'Über uns' } } })
  .image({ name: 'Harbour', remoteId: 'harbour', image: { fileName: 'harbour.jpg', width: 1600, height: 1200, alt: 'Boats' } })
  .folder({ name: 'Staff', sectionId: 6 })   // a section anonymous users may not read
  .folder({ name: 'Old', trashed: true })    // in the trash, for restoreContent
  .tag('Topics', { id: 1 })
  .tag('Pasta', { parentId: 1 });
```

- The root folder is object 1 at node 2; new objects count from 50 and nodes from 60, in the order you add them, so a
  test can name them. Give `id`, `nodeId`, `remoteId` or `nodeRemoteId` to fix one.
- The keys besides the fields: `sectionId`, `ownerId`, `language`, `published`, `modified`, `hidden`, `priority`,
  `sortField`, `sortOrder`, `urlAlias` (the part of the address), `states`, `translations`, `alwaysAvailable`,
  `trashed`.
- Fields go by attribute identifier (`name`, also for the field `name_field`). Rich text takes plain text (a paragraph
  per block), simple HTML or the stored XML; an image a file name or `{ fileName, width, height, alt, mimeType }`; a
  relation a remote id or an object id; a selection option names or ids; keywords a comma list or an array.
- The users: the anonymous user (10) and the administrator (14), the owner of everything by default. Sections 1
  (standard), 2 (users), 3 (media) and 6 (restricted); 2 and 6 cannot be read anonymously. State groups `ez_lock`
  and `review` (`draft`, `approved`, `rejected`).

### Layouts of the page builder

`.layout(layout, rules)` adds a published layout (explayouts) and the pages it is given to, and the root query
`layout(id | identifier | urlAlias)` and `Location.layout` answer it as the kernel does:

```ts
import { mockSite } from '@exponentialcms/mock';

const site = mockSite()
  .folder({ name: 'News', nodeId: 60 }, (news) => news.article({ title: 'Hello', nodeId: 61 }))
  .layout({ id: 2, identifier: 'header_footer', shared: true, zones: [{ identifier: 'header', blocks: [{ id: 1, definition: 'html', parameters: { content: '<b>Brand</b>' } }] }] })
  .layout(
    {
      id: 29,
      identifier: 'home',
      zones: [
        { identifier: 'header', linkedLayoutId: 2, linkedZone: 'header' },   // shows the shared zone's blocks
        { identifier: 'main', blocks: [
          { id: 10, definition: 'title', parameters: { title: 'Welcome' } },
          { id: 11, definition: 'list', viewType: 'grid', collection: { type: 'manual', nodeIds: [61] } },
          { id: 12, definition: 'two_columns', children: [{ id: 13, definition: 'text', placeholder: 'left', parameters: { content: 'Left' } }] },
        ] },
      ],
    },
    ['', { urlAlias: 'news', subtree: true }],   // the front page, and News with every page below it
  );
```

- A rule is an URL alias (`''` is the front page) or `{ urlAlias, subtree: true }`; an exact rule wins over a subtree
  rule, a longer alias over a shorter one.
- A zone is linked only with both `linkedLayoutId` (above 0) and `linkedZone` (not empty); it then shows the blocks
  of the zone at the end of the link chain, as the kernel's `resolveLinkedSource()` follows it: any target layout
  (normally one with `shared: true`), and a cycle or a target that does not exist stops at the last zone reached.
  `linkedLayoutId` and `linkedZone` are answered each as stored (`0` and `''` are `null`).
- Empty view types, names and placeholders of blocks are `null`; the layout name and type are answered as stored.
  Blocks are in their stored `position` (default: the order given). A layout with `group: 'admin'` is never
  answered, and `layout(id: 1, identifier: null)` counts two arguments, as on a real site.
- `items` are the content of a manual collection the user may read, in order; a dynamic collection has none (its query
  runs when the site renders the page). The answer names the cache tags of those items; there is no tag of the layout
  itself, as on a real site.
- Only published layouts exist in the mock, as only published layouts are answered by the API.

### Generating it from a site's summary

```ts
import { readFile } from 'node:fs/promises';
import { createMockServer, generateContent } from '@exponentialcms/mock';

const sdl = await readFile('schema.graphql', 'utf8');            // exp:graphql:schema
const summary = JSON.parse(await readFile('summary.json', 'utf8')); // exp:graphql:schema --format=summary
const mock = createMockServer({ schema: sdl, classes: summary, site: generateContent(summary, { seed: 1, perClass: 3, languages: ['eng-GB', 'ger-DE'] }) });
```

Containers go below the root (some nested), the other classes below the containers. Every datatype gets a sensible
value: text, rich text XML, images with sizes, dates in ISO 8601, prices, links, e-mail addresses at example.com,
keywords, selections from the field's options, relations to earlier objects (images for image relations), tags. Every
second object is translated into the further languages. The same seed gives the same site, byte for byte.

### Rich text links

Links are stored as the kernel stores them: an external address as an entry of the URL table
(`<link url_id="3">`, the site's `urls`, filled from the fixtures), a link to content by its node or object id
(`<link node_id="61">`). In HTML of a fixture or of `format: HTML`, `<a href="eznode://61">`, `ezobject://51` and
`#part` link content and anchors; a script address keeps its text only. Stored XML in the old fixture form
`<link url="...">` is still accepted and converted on load (and in a `RAW` mutation). `RichText.links` answers
every link as the kernel does: `href` is the address in the siteaccess (the URL alias of content the user may read,
the address of the URL table when it is `http`, `https`, `mailto`, `tel` or relative), `null` for what does not
exist or may not be read, and the answer names the purge tags of the linked locations (and `l<node>` / `c<object>` of
an id that did not resolve). A protocol-relative address (`//host`) is refused like an unsafe scheme; at most 500 links
of a field are resolved. `RichText.html` links the same addresses but, like the kernel's, names no tags of linked
locations.

```graphql
{ node(id: 61) { ... on article { body { xml links { urlId url nodeId objectId href anchor } } } } }
```

### Changing it in a test

`mock.store` is the site in memory: `mock.store.object(51)`, `mock.store.node(61)`, `mock.store.data` (sections,
users, tags). Change it directly for a case the mutations do not reach (a user who may read but not write:
`mock.store.data.users.push({ id: 20, login: 'reader', name: 'Reader', canWrite: false })` and a key with `userId: 20`).

## Queries

Every root query of the kernel answers: `node`, `content` (and `content(id, version)`), `preview`, `children`, `search`,
`currentUser`, `siteaccess`, `translations`, `contentClasses`, `tag` and `tags`. The rules:

- `node` needs exactly one of `id`, `remoteId`, `path`, `urlAlias` (`""` and `/` are the root of the siteaccess);
  otherwise `BAD_USER_INPUT`. Content that is not there, hidden, trashed or in a section the user may not read is `null`.
- Lists: `limit`/`offset` or `first`/`after` (the cursor is the kernel's, `base64("exp:<position>")`; a cursor it did
  not give is `BAD_USER_INPUT`), `depth`, `classes` (an unknown class is left out), `sortField`/`sortOrder` (default:
  the parent's), `totalCount`. `DefaultListLimit` 25 and `MaxListLimit` 100, both in `limits`.
- `search` needs a text or a filter (`BAD_USER_INPUT`). The default engine, like the kernel's, finds by words only and
  answers empty `facets`; `searchEngine: 'eZSolr'` finds by filters alone and counts the facets `class`, `section`,
  `year` and `author`.
- Languages: the siteaccess's languages pick the translation; `language` asks for another and falls back when the
  object has none; `language` and `languages` of the content say what was read.
- `contentClasses` and `__schema` answer every request (`introspection: 'enabled'`, the kernel's default since
  6.0.15); with `introspection: 'signed-in'` they need a signed-in request (`INTROSPECTION_DISABLED` otherwise).
- Depth (12) and complexity (1000) are checked before a query runs, with the kernel's counting.

### Siteaccesses

```ts
import { createMockServer } from '@exponentialcms/mock';

createMockServer({
  siteaccesses: [
    { name: 'site', languages: ['eng-GB'], rootNodeId: 2 },
    { name: 'ger', languages: ['ger-DE', 'eng-GB'] },
    { name: 'intranet', enabled: false },          // 404 DISABLED
    { name: 'public', mutations: false },          // a read-only API
  ],
});
```

`X-Siteaccess` picks one; an unknown name answers in the first, as a real site answers in the one of its host.

## Mutations

All of them: `createContent`, `updateContent`, `translateContent`, `publishDraft`, `deleteContent`, `moveContent`,
`hideContent`, `revealContent`, `addLocation`, `assignSection`, `setObjectStates`, `restoreContent`, `uploadImage`
(multipart, as the client sends a `File`), `uploadFromUrl` (with `uploadFromUrlHosts`) and `createPreviewToken`.

- Who: anonymous requests (unless `anonymousMutations`), keys without `graphql:write`, public keys and `GET` are
  `FORBIDDEN`; with `mutations: false` a mutation is `DISABLED`. Content the user may not read is `NOT_FOUND`; content
  it may read but not change (`canWrite: false`) `FORBIDDEN`; a top-level location is never moved or removed.
- Input: fields in the string format of their datatype (an integer as digits, a date as a Unix time, a selection by
  option names separated by `|`, a relation list by ids separated by `-`), rich text with `format: TEXT` or `HTML`;
  wrong input is `BAD_USER_INPUT`, as is a missing required field of new content.
- Drafts: `publish: false` leaves a draft (new content has no location until `publishDraft`); `content(id, version)`
  reads it for its author or an editor; `createPreviewToken` makes a signed token that `preview(token)` reads without
  signing in, until it expires (`now` lets a test move the clock).
- Workflows: `workflow: ({ mutation, contentId }) => 'PENDING' | 'CANCELLED' | undefined` holds or cancels a publish.

## Information collection (a proposed kernel piece)

Exponential 6.0.15 collects form data (feedback and contact forms) only through its web form. The mock carries the
API piece proposed in @exponentialcms/forms (docs/design.md), so form code can be tested end to end before a kernel
has it: the mutation `submitCollection` and, in `contentClasses`, `informationCollector` and `constraints` of each
field. The default schema has the stock class `feedback_form` (collectors `sender_name`, `subject`, `message`,
`email`).

```ts
import { createClient } from '@exponentialcms/client';
import { createMockServer, mockSite } from '@exponentialcms/mock';

const mock = createMockServer({
  site: mockSite().content('feedback_form', { name: 'Contact' }),
  collections: { perCaller: 5, windowSeconds: 600, captchaClasses: [], redirects: { feedback_form: '/thanks' } },
});
await createClient({ url: 'https://www.example.com', fetch: mock.fetch }).request(
  `mutation SubmitCollection($fields: [CollectionFieldInput!]!) { submitCollection(contentId: 50, fields: $fields) { status } }`,
  { fields: [{ identifier: 'sender_name', value: 'Ada' }, { identifier: 'subject', value: 'Hi' }, { identifier: 'message', value: 'Hello' }, { identifier: 'email', value: 'ada@example.com' }] },
);
mock.collections(50); // [{ values: { sender_name: 'Ada', ... }, creator: 'ip:local', ... }]
```

- An anonymous caller may send it without `anonymousMutations` when it is the only root field (`__typename` may come
  along); a public read key never may.
- Limits count an anonymous caller by its socket address (`local` for `mock.fetch`; `startMockServer` passes the
  real one, as does `mock.handle(request, { address })`). `X-Forwarded-For` counts only when the socket is in
  `collections.trustedProxies` (`['local']` to test addresses through `mock.fetch`) or the request's key has the
  scope `collect:proxy` (the proposed piece `trustedProxy`, for server-side form handlers); any other is ignored.
- Errors: `NOT_FOUND` (missing, hidden or unreadable content), `BAD_USER_INPUT` with `extensions.fieldErrors`
  (`[{ field, code, message }]`: `REQUIRED`, `TOO_LONG`, `INVALID_EMAIL`, `NOT_INTEGER`, `OUT_OF_RANGE`,
  `UNKNOWN_OPTION`, `INVALID_DATE`, `INVALID_VALUE`, `UNKNOWN_FIELD`, `NOT_COLLECTOR`, `CAPTCHA`) or
  `extensions.reason` (`not_a_form`, `already_collected`, `idempotency_key`), `FORBIDDEN` with reason
  `anonymous`, `RATE_LIMITED` with `retryAfter`.
- A non-empty `honeypot` is answered `COLLECTED` and nothing is stored. The default captcha check accepts the token
  `test-captcha-pass`; pass `collections.verifyCaptcha` for your own.
- To test code against a kernel without the piece, pass a schema without the mutation: the answer is `VALIDATION`.

## Forms on the API contract (the feature set `forms`)

Exponential 6.0.15 or later has the feature set `forms` on its API contract (the operations `formsDefinition`,
`formsSubmit` and `formsSubmissions` of @exponentialcms/api); a site switches it on with `rest.ini
[ApiOperationSettings] EnabledSetList[]=forms`. The option `forms` answers them below
`/api/content/v1/forms/forms/{nodeId}`, as a site with `[ApiOperationSettings] EnabledSetList[]=forms` does; without
it they answer 404. Submissions land in the same list `mock.collections()` reads. `collections.anonymous` and
`collections.userData` are collect.ini (CollectAnonymousData, CollectionUserData) for both.

```ts
import { createMockServer, mockSite } from '@exponentialcms/mock';

const mock = createMockServer({
  site: mockSite().content('feedback_form', { name: 'Contact' }), // object 50 at node 60
  // a recipient address the site hides (graphql.ini HiddenFieldList[]): a site's exported schema never shows it
  forms: { fields: { feedback_form: [{ identifier: 'recipient', type: 'ezemail' }] }, hiddenFields: ['feedback_form/recipient'] },
});
// formsDefinition and formsSubmit (the typed operations of @exponentialcms/api send the same requests)
const forms = 'https://www.example.com/api/content/v1/forms/forms/60';
const form = await (await mock.fetch(forms)).json(); // fields without recipient, apiSubmittable: true
await mock.fetch(`${forms}/submissions`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ values: { sender_name: 'Ada', subject: 'Hi', message: 'Hello', email: 'ada@example.com' } }),
}); // {"collectionId":1,"handling":"multiple","mailSent":true}
mock.forms?.hiddenFields.push('*/email'); // a required field hidden: apiSubmittable false, formsSubmit 409
mock.forms?.refuseNext.push('email'); // the next formsSubmit only: 422 unknown_field for email (a field hidden after the app read the form)
```

- The definition lists the collector fields that `hiddenFields` and `hiddenDatatypes` (default `ezuser`, `ezpassword`)
  do not hide, with `supported` (ezstring, eztext, ezemail, ezinteger, ezfloat, ezboolean, ezoption) and the JSON
  Schema of `values`. A required hidden field makes it `apiSubmittable: false`.
- Errors are problem documents (`application/problem+json`, `code`): 404 `not_found` (no readable published form at
  the node; a hidden one is not revealed), 409 `not_api_submittable`, 401 `unauthorized` (anonymous where
  `collections.anonymous` is false), 422 `unknown_field` (a field the definition does not offer, a hidden one too,
  refused before anything is stored: `errors[]` with `field` and a message), 422 `invalid` (`errors[]` with `field`
  and the datatype's message, never the value), 409 `already_submitted` (`unique`), 403 `forbidden` (a public read key, or a
  key without the scope `edit`; an anonymous request without a key may submit), 429 `rate_limited` (the API's rate
  limits, `rateLimit`).
- `mailSent` is true when the form's collector type (`collectorTypes`, default `feedback` for `feedback_form`) is in
  `sendEmail` (default `feedback`). The submissions list needs a user in `readers` (default the administrator, 14).

## Commerce on the API contract (the feature set `commerce`)

Exponential 6.0.15 or later has the feature set `commerce` on its API contract: products and prices, the customer's
orders, the basket with signed tokens, checkout through the shop's operations and the wish list (the operations
`commerce*` of @exponentialcms/api); a site switches it on with `rest.ini [ApiOperationSettings]
EnabledSetList[]=commerce`. The option `commerce` answers them below `/api/content/v1/commerce`,
as a site with `[ApiOperationSettings] EnabledSetList[]=commerce` does; without it they answer 404. The catalogue is
the option's own or, where it names none, the option `shop`'s: products by content id, the VAT rule of the country
`*` (the contract has no buyer country), the discount percent per user, the payment gateway.

```ts
import { createMockServer, mockSite } from '@exponentialcms/mock';

const mock = createMockServer({
  site: mockSite().folder({ name: 'Shop' }, (shop) => shop.article({ title: 'Mug' })), // Mug: object 51 at node 61
  commerce: { products: { 51: { price: '100.00' } }, payment: { redirectUrl: 'https://pay.example.test/session' } },
});
// the requests the typed commerce* operations of @exponentialcms/api send
const shop = 'https://www.example.com/api/content/v1/commerce';
const call = async (method: string, path: string, token: string, body?: unknown): Promise<Record<string, unknown>> => {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Exponential-Basket': token };
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  return (await (await mock.fetch(`${shop}${path}`, init)).json()) as Record<string, unknown>;
};
const { token } = (await (await mock.fetch(`${shop}/basket`, { method: 'POST' })).json()) as { token: string }; // commerceBasketCreate: a signed token, answered once
await call('POST', '/basket/lines', token, { nodeId: 61, quantity: 2 }); // commerceBasketAdd: totals.totalIncVat 238
await call('POST', '/checkout', token, { firstName: 'Ada', lastName: 'Example', email: 'ada@example.test' }); // status review
const paying = await call('POST', '/checkout/confirm', token); // status payment, redirectUrl https://pay.example.test/session?order=1001
mock.completeCommercePayment(Number(paying['orderId'])); // the gateway's callback: the order is Paid, the token's basket gone
```

- Baskets as `expApiBasket` keeps them: an anonymous token `<32 hex id>.<32 hex HMAC>` in `X-Exponential-Basket`; a
  signed-in user's one basket, into which a token sent along is merged (the token's basket is then gone). An unused
  basket expires after `sessionTimeout` seconds (default 3600, site.ini `SessionTimeout`).
- Amounts are numbers rounded to 4 digits, as `expCommerceExport::num()` writes them: a line's unit prices include
  the discount of the discount rules (`discounts` per user id), `totals` include the shipping handler's cost
  (`shipping: { cost, vatPercent }`).
- Checkout: `commerceCheckoutStart` makes the temporary order with the account (`status: review`), confirm answers
  `placed` without a gateway, or `payment` with the gateway's address when it is https (`?order=<id>` added; another
  address gives `payment` without one). `mock.commerceOrders()` lists the orders, temporary ones too.
- Errors are problem documents in the kernel's order: 401 `unauthorized` (anonymous where the policy needs a user,
  or shop/buy when `anonymousBuy` is false), 403 `forbidden` (`noBuy`), 403 `insufficient_scope` (an API key without
  `read` for reads or `edit` for changes), 422 `invalid` with `errors[]` (the operation's input schema, as
  `expJsonSchemaValidator` words them: `/quantity: less than 1`, `/price: not allowed here`), then the operation's own:
  401 `basket_token_invalid` (forged), 401 `basket_token_required` (a change without a token), 404 `basket_gone`
  (expired or checked out), 404 `not_found` (no readable product at the node, a line of another basket, another
  customer's or a temporary order), 409 `checkout_running`, 409 `basket_empty`, 409 `no_checkout`, 401
  `sign_in_required` (`guestCheckout: false`).
- Companies, price lists and quotes of the option `shop` are not part of the contract (Exponential has no B2B operations) and do
  nothing here.

## The GraphQL shop (a proposal, not in Exponential)

Exponential's shop on the API is the feature set `commerce` above (REST and the contract's operations). Its GraphQL
schema has no shop, and no version of Exponential has business customers (companies, price lists, approval, quotes).
The option `shop` adds the API proposed by `@exponentialcms/commerce`
(docs/design.md there) to the schema and answers it, so basket and checkout code can be tested end to end:

```ts
import { createMockServer, mockSite } from '@exponentialcms/mock';

const mock = createMockServer({
  site: mockSite().article({ id: 100, title: 'Shirt' }),
  shop: {
    products: { 100: { price: '100.00', vatIncluded: false } },
    vatRules: [{ country: '*', vatPercent: 19 }, { country: 'AT', vatPercent: 20 }],
    shipping: [{ id: 'dhl', name: 'DHL', cost: { EUR: '4.90' }, vatPercent: 19 }],
  },
});
```

- `productPrice`, `productPrices`: the caller's price (VAT per country with the rule order of the kernel's VAT
  handler, `discounts` per user id, a company's `priceLists`, `prices` per currency as `ezmultiprice`), as `Money`
  in minor units. Content that cannot be read, or is not a product, is `null`.
- `basketCreate` answers an anonymous caller a token (256 bits, kept hashed) once; every basket field of an anonymous
  caller needs it (else `NOT_FOUND`). A signed-in user's basket is bound to the user; a signed-in call with a token is
  `BAD_USER_INPUT` (`reason: TOKEN_NOT_EXPECTED`), `basketMerge(token)` moves an anonymous basket in.
- No field takes a price. `checkout(token, account, expectedTotal, idempotencyKey)` re-prices the basket for the
  account's country and answers `BAD_USER_INPUT` with `reason: PRICE_CHANGED` and `extensions.totalGross` when the
  total differs; the same idempotency key answers the same order. `shop.payment` makes it answer a payment step.
- `order(id)` is `NOT_FOUND` unless the caller is the buyer, an APPROVER or ADMIN of the buyer's company, or in
  `shop.administrators`; `myOrders` lists the caller's; `orderByReceipt(receiptToken)` opens one by its token.
- `companies`: an order of a BUYER above `approvalLimit` is `AWAITING_APPROVAL` until an APPROVER or ADMIN (never
  the buyer) calls `orderApprove`. `quoteRequest` turns a basket into a quote, `mock.offerQuote(id, prices,
  validUntil)` answers it, `quoteAccept` fills the basket at the offered prices.
- A basket that is gone (unknown or expired token, checked out, merged) is `NOT_FOUND` with `reason: BASKET_NOT_FOUND`;
  a missing item or content is a plain `NOT_FOUND`, so a client replaces its token only on the first. An option field
  chosen twice is `DUPLICATE_OPTION`.
- Approval fails closed: a company with `approvalLimit`s but none in the basket's currency sends every BUYER order of
  that currency to approval. A quote is accepted once (`quoteAccept` sets it `ACCEPTED`); its lines keep their
  quantities (`QUOTE_LINE`; they can be removed), and its `validUntil` is checked again at checkout (`QUOTE_EXPIRED`).
  A replayed checkout (same idempotency key) answers the original order and payment step.
- `mock.shopOrders()` reads the stored orders; `basketsPerMinute` limits new anonymous baskets per caller (the socket
  address, or `X-Forwarded-For` from a key with the scope `shop:proxy`, the proposed `trustedProxy` piece).
- Without the option the schema has none of it (a kernel of today).

## Sign-in with an external OpenID Connect provider

The option `oidc` adds a provider such as Google or Keycloak below `/oidc` of the mock's address. Point an app's
sign-in at the issuer `<mock url>/oidc`: it reads `/.well-known/openid-configuration`, sends the user to the login
form at `authorize`, and gets an RS256 id_token with the nonce of its request from `token`.

```ts
import { exampleSite, startMockServer } from '@exponentialcms/mock';

const server = await startMockServer({
  site: exampleSite(),
  oidc: {
    clients: [{ clientId: 'app', clientSecret: 'app-secret', redirectUris: ['http://127.0.0.1:3000/auth/oidc/callback'] }],
    users: [{ login: 'ada', password: 'lovelace', sub: 'user-ada', email: 'ada@example.org' }],
  },
});
// EXPONENTIAL_OIDC_ISSUER = `${server.url}/oidc`

// an app must refuse each of these: the next id_token is signed by a key the JWKS does not publish, or carries another
// nonce, audience or issuer, or has expired
server.mock.oidc?.faultNextIdToken('signature');
```

`server.mock.oidc.issued` lists the id_tokens given out, each with the fault it was made with.

## Faults: testing retries and error handling

```ts
mock.faults.serverError({ status: 503, times: 2 });   // two 503s, then the real answer
mock.faults.rateLimit({ retryAfter: 1 });             // 429 RATE_LIMITED, Retry-After: 1
mock.faults.shieldChallenge();                        // 429 with Request-Shield-Challenge
mock.faults.networkError({ times: 3 });               // fetch rejects; over HTTP the connection drops
mock.faults.timeout();                                // no answer until the client aborts
mock.faults.delay(200);                               // the real answer, late
mock.faults.respond(200, '<html>maintenance</html>'); // anything else
mock.faults.clear();
```

Each takes `times`, `endpoint` (`graphql`, `subscribe`) and `match(request)`. The real rate limits are on too
(`rateLimit: { anonymous: 120, limit: 600, publicKey: 3000, windowSeconds: 60 }`, or `false`).

## Persisted queries

```ts
import { createClient } from '@exponentialcms/client';
import { createMockServer } from '@exponentialcms/mock';

const queryText = 'query Articles { children(parentId: 60) { nodes { name } } }';
const mock = createMockServer({ persistedQueries: { menu: 'query Menu { children(parentId: 2) { nodes { name url } } }' } });
const client = createClient({ url: 'https://www.example.com', fetch: mock.fetch });
await client.persisted('menu');           // GET ?id=menu
mock.persist(queryText, 'articles');      // returns the SHA-256
```

Apollo's automatic persisted queries work as on a real site: a hash alone answers `PERSISTED_QUERY_NOT_FOUND` until a
signed-in request sent the text with it (`automaticPersistedQueries`), a wrong hash is `BAD_USER_INPUT`, and
`persistedQueriesOnly: 'anonymous'` refuses other queries of anonymous requests with `PERSISTED_QUERY_REQUIRED`.
At most `maxPersistedQueries` (1000) automatic ones are kept; the oldest goes first.

### The response cache

The answers of persisted queries are kept as on a real site (`responseCache`, default on, for `responseCacheTtl`
seconds), per siteaccess, user, query, variables and operation:

- `X-GraphQL-Cache: MISS` the first time, `HIT` after; `BYPASS` for an answer that is not kept (it has errors, or it
  names the signed-in user with `currentUser`). An ad-hoc query has no `X-GraphQL-Cache`.
- A kept answer's body is the same for every request: its request id is only in `X-Request-Id`. It has a strong
  `ETag`; a request with that `If-None-Match` gets `304 Not Modified` without a body. Every other answer has a weak
  `ETag`.
- `Cache-Control`: `public, max-age=0, must-revalidate` for an anonymous kept answer, `private, no-cache` for a
  signed-in one, `private, no-store` for everything else.
- Every change of content (any event of the journal) and every stored persisted query expire it.

## Revalidation by webhooks

Every mutation notes its events (`publish`, `update`, `trash`, `delete`, `move`, `hide`, `reveal`, and `mutation`
with the mutation's name) in the journal. Send them to the webhook route of your app, signed as the kernel signs them:

```ts
import assert from 'node:assert/strict';
import { apiKey, createClient, createWebhookReceiver, webhookResponse } from '@exponentialcms/client';

const purged: string[] = [];
const receiver = createWebhookReceiver({ secret: 'test-secret', invalidate: (tags) => void purged.push(...tags) });
const editor = createClient({ url: 'https://www.example.com', fetch: mock.fetch, auth: apiKey('expk_writer') });
const route = async (request: Request) => webhookResponse(await receiver(request));

await editor.request('mutation { updateContent(id: 51, fields: [{ identifier: "title", value: "New" }]) { status } }');
const deliveries = await mock.webhooks.deliver(route, { secret: 'test-secret' });   // or a URL of a running app
assert.equal(deliveries[0]?.status, 204);
```

`deliver` sends what this target has not had yet (or `events`), filtered by `kinds` (default: every kind of the
kernel but `clear`, as an end point with an empty `Events[]`). `signWith` forges a signature and `timestamp` an old
time, for the receiver's 401. `mock.webhooks.ping()` sends a test event, `mock.webhooks.request(event)` builds the
signed request without sending it, and `mock.emitEvent({ event: 'clear', data: { scope: 'content' } })` adds an event
of your own (a cache clear, a package's kind).

## Subscriptions

`/api/graphql/subscribe` speaks graphql-sse ("distinct connections") as the kernel does: `: subscribed`, then an
`event: next` with `id: 1.<n>` per event the subscriber may read, after its kind and filters (`classes`, `parentId`,
`subtreeId`); `Last-Event-ID` replays what was missed. Anonymous subscriptions are `FORBIDDEN` unless
`anonymousSubscriptions`. `mock.closeSubscriptions()` ends every stream at once (the client reconnects).
`heartbeatSeconds` (15), `subscriptionMaxDuration` (280) and `subscriptionIdleTimeout` (0) set the timers, in seconds
(0 switches one off); the timers never keep a test process alive. More than `maxSubscriptions` (200) open streams,
`maxSubscriptionsPerUser` (5) of one signed-in user or `maxSubscriptionsPerAddress` (10) of one address (the
`X-Forwarded-For` header) answer `429` with `SUBSCRIPTION_LIMIT`. An event whose answer cannot be written is left out,
and the stream goes on with the next.

An event can be recipient-only, as the kernel's kinds declared with `'recipient' => true` are
(Exponential 6.0.15 or later): it reaches the subscribers signed in as that user (an OAuth token or a key with that
`userId`) and nobody else, never an anonymous subscriber, and no webhook carries it. The recipient is no field of the
event. The first such kind is `notification.created` of the feature set notifications (fields `id`, `type`, `source`,
`reference`; subscribe with `contentEvents(events: [notification_created])`):

```ts
mock.notify(15, { id: 7, type: 'sandbox.test', source: 'shop', reference: 'order/42' });
// the same: mock.emitEvent({ event: 'notification.created', data: { id: 7, ... }, recipients: [15] })
```

A `notification.created` without exactly one recipient is refused. `recipients` works on any other kind too (a test of
your own per-user kind); an app that streams such events to a browser has to subscribe with that user's token,
server-side.

## Limits and refusals

- Every answer has the `X-RateLimit-*` headers, a refused one (401, 403, 400) too, and a refused request counts against
  the limit of its address.
- A body over `maxBodyBytes` (1 MiB; a multipart body: `maxMultipartBytes`, 32 MiB) answers `413`; the HTTP server stops
  reading it.
- An API key in the address (`?key=expk_...`) is refused with `401`; an OAuth token may come as the `token` parameter
  (an `EventSource` cannot send headers).
- The request log keeps the newest `maxRequests` (1000), the journal `maxEvents` (10 000); event positions keep
  counting across `reset()`, so an SSE id of before a reset never names an event of after it.
- `reset()` also brings the keys and the persisted queries back to what the constructor had.

```ts
for await (const event of client.subscribe('subscription { contentPublished(classes: ["article"]) { objectId content { name } } }')) {
  console.log(event);
}
```

## Assertions

```ts
mock.assertRequested({ operationName: 'Page', variables: { alias: 'news' } }, 1);
mock.assertNotRequested({ query: 'search' });
mock.assertEvents([{ event: 'publish' }, { event: 'mutation', mutation: 'createContent' }]);
mock.lastRequest?.cacheTags;            // ['ez-all', 'c50', ...]
mock.findRequests({ status: 429 });
```

Each request record has the method, path, headers (lower case), body, query, variables, operation name (from the
document when the request does not name it), the persisted id, status, response headers, the parsed answer, the cache
tags, the fault that answered and the user and siteaccess.

## A site's own schema and extensions

`createMockServer({ schema })` takes the schema of any site (`exp:graphql:schema`): the class types are read from its
descriptions, or exactly from `classes` (the summary). The layouts of the page builder answer from `.layout()` (see
Layouts); root fields of other extensions (migrations, the website sidebar) answer `null` or
an empty list; give them answers with `resolvers`:

```ts
import { readFile } from 'node:fs/promises';
import { createMockServer } from '@exponentialcms/mock';

const sdl = await readFile('schema.graphql', 'utf8');
createMockServer({
  schema: sdl,
  resolvers: { Query: { migrationStatus: () => ({ pending: 0, failed: 0, orphans: 0, total: 3, ready: true, warnings: [], errors: [] }) } },
});
```

A resolver throws `new MockApiError('FORBIDDEN', '...')` for an error with a kernel code; any other error is answered
as `INTERNAL` without its message, as the kernel does.

## Checking the mock against a real site

```sh
EXPONENTIAL_CONTRACT_URL=https://demo.example.com npm run test:contract
EXPONENTIAL_SITE_SDL=schema.graphql EXPONENTIAL_SITE_SUMMARY=summary.json npm run test:contract
```

The first sends the same anonymous reads to the site and the mock and compares the shapes of the answers, the error
codes and paths, the headers and the kinds of cache tags. The second loads the site's schema with generated content
and checks that every class type answers its fields; with both, a class fragment is compared with the real site.

## Troubleshooting

- **`VALIDATION` on a class field**: ask for it in an inline fragment (`... on article { title }`), as on a real site.
- **`null` where content exists**: it is hidden, trashed, in a section the user may not read, or not translated into
  a language the siteaccess shows and not always available.
- **A test hangs on a subscription**: leave the loop (or abort the signal); `mock.closeSubscriptions()` ends every
  stream, and `server.close()` of `startMockServer` too.
- **A changed default schema**: run `node scripts/embed-schema.mjs` after editing `schema/default.graphql`; a test
  checks that the two agree.
