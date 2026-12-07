# @exponentialcms/mock

[![CI](https://github.com/se7enxweb/exponentialcms-mock/actions/workflows/ci.yml/badge.svg)](https://github.com/se7enxweb/exponentialcms-mock/actions/workflows/ci.yml) [![Live integration](https://github.com/se7enxweb/exponentialcms-mock/actions/workflows/live.yml/badge.svg)](https://github.com/se7enxweb/exponentialcms-mock/actions/workflows/live.yml) [![License: MIT OR LGPL-2.1-or-later OR GPL-2.0-or-later](https://img.shields.io/badge/license-MIT%20OR%20LGPL--2.1--or--later%20OR%20GPL--2.0--or--later-blue)](LICENSING.md)

An in-memory mock of the GraphQL API of the [Exponential CMS](https://github.com/se7enxweb/exponential), for unit and
end-to-end tests of apps and of the SDK packages. It runs real GraphQL (graphql-js) against the schema of a site, so a
query that a real site refuses is refused here too, with the same error codes, and it answers from a content tree in
memory: lookups by id, remote id, path and URL alias, lists with cursors, search, languages, rights, drafts and preview
tokens, the mutations, cache tags, persisted queries, API keys, rate limits, subscriptions over SSE and signed
webhooks, plus the feature sets `forms` and `commerce` of the REST API contract. TypeScript, ESM and CommonJS, Node.js
20 or later, one runtime dependency (`graphql`).

> **A test and development tool, never a production server.** The mock keeps everything in memory and forgets it on
> restart, signs in with the test keys you give it, and imitates the answers of Exponential 6.0.15 or later closely
> enough to test a client, not to serve visitors. Use it in unit tests, end-to-end tests and local development of a
> front end; point production at a real Exponential site. See [What it does not emulate](#what-it-does-not-emulate).

## Install

> Not on npm yet: until the first release, install it from GitHub
> (`npm i -D github:se7enxweb/exponentialcms-mock`).

```sh
npm i @exponentialcms/mock @exponentialcms/client --save-dev
```

| Package | Version | |
|---|---|---|
| `graphql` | `^16.11.0` | dependency, installed with it |
| `@exponentialcms/client` | `^1.0.0` | optional peer: the client your tests use against `mock.fetch`; the mock runs without it |

> New here? The [5-minute Hello World](https://github.com/se7enxweb/create-exponentialcms/blob/main/docs/getting-started.md) runs Exponential 6 in a container and puts a typed query on a page.

## Quick start

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@exponentialcms/client';
import { createMockServer, mockSite } from '@exponentialcms/mock';

const mock = createMockServer({
  site: mockSite().folder({ name: 'News' }, (news) => news.article({ title: 'Hello', intro: 'The first story.' })),
  keys: [{ key: 'expk_test', scopes: ['graphql:read', 'graphql:write'] }],
});
const client = createClient({ url: 'https://www.example.com', fetch: mock.fetch });

test('the news page', async () => {
  const data = await client.request<{ node: { name: string; children: { nodes: { name: string }[] } } }>(
    '{ node(urlAlias: "news") { name children { nodes { name } } } }',
  );
  assert.deepEqual(data.node.children.nodes, [{ name: 'Hello' }]);
  mock.assertRequested({ query: 'urlAlias' }, 1);
});
```

`mock.fetch` never touches the network. For an app that calls the API itself (a server under test, a browser test),
start it over HTTP on 127.0.0.1:

```ts
import { startMockServer, exampleSite } from '@exponentialcms/mock';

const server = await startMockServer({ port: 4010, site: exampleSite() });
// EXPONENTIAL_URL=http://127.0.0.1:4010 ... then
await server.close();
```

## Content

- `mockSite(options)` builds a tree in code: `.folder()`, `.article()`, `.image()`, `.user()` and `.content(classIdentifier, fields)`,
  each with a callback for its children, `.tag()` and `.layout()` (a layout of the page builder and its rules). Fields
  take friendly values: plain text or HTML for rich text (`<a href="eznode://61">` and `ezobject://51` link content),
  `{ fileName, width, height, alt }` for an image, a remote id for a relation. Ids are predictable (objects from 50,
  nodes from 60; the root folder is object 1 at node 2) or given (`id`, `nodeId`, `remoteId`).
- `exampleSite()` is a small ready-made site (news with articles, a translated page, an image, and three layouts: a
  shared header and footer, the front page and the news section) for examples.
- `generateContent(summary, { seed, perClass, languages })` fills every class of a site's summary
  (`contentClasses`, or `exp:graphql:schema --format=summary`) with deterministic values per datatype.
- A site's own schema: `createMockServer({ schema: sdl, classes: summary, site: generateContent(summary) })`.

## API reference

The full reference of every export, generated from the TSDoc of the source, is
[docs/api-reference.md](docs/api-reference.md) (`npm run docs:api`); the guide with longer examples is
[docs/guide.md](docs/guide.md). The main exports:

| Export | What it does |
|---|---|
| `createMockServer(options)` | the mock: `fetch`, `handle(request)`, `requests`, `lastRequest`, `events()`, `faults`, `webhooks`, `reset()`, `store`, assertions |
| `startMockServer(options)` | the same over node:http: `{ mock, url, port, close() }` |
| `mockSite(options)`, `exampleSite()` | the fixture builder, and a ready-made site |
| `generateContent(summary, options)` | deterministic content for every class of a summary |
| `DEFAULT_SCHEMA` (`schema/default.graphql`) | the compact default schema: the roots, Content, Location, lists, search, the value types, folder, article, image, user, feedback_form |
| `classesFromSchema(schema)`, `classesFromSummary(summary)` | the classes of a schema or a summary |
| `MockApiError(code, message, extensions?)` | an error with a kernel code (and more extensions), for resolvers of yours |
| `mock.collections(contentId?)`, `validateCollectedValue(field, value)` | information collection (`submitCollection`, a GraphQL proposal of @exponentialcms/forms that Exponential does not have): what was stored, the datatype rules |
| `mock.forms`, option `forms` | the feature set `forms` of the API contract (`formsDefinition`, `formsSubmit`, `formsSubmissions`): hidden fields, `apiSubmittable`, 409 `not_api_submittable` |
| `mock.commerce`, option `commerce`, `mock.commerceOrders()`, `mock.completeCommercePayment(orderId)` | the feature set `commerce` of the API contract (the `commerce*` operations of @exponentialcms/api): products with prices, the basket with signed tokens (`X-Exponential-Basket`), checkout to the payment gateway's https page, the customer's orders, the wish list, every problem of the kernel |
| `shop` option, `mock.shopOrders()`, `mock.offerQuote(id, prices, validUntil)`, `SHOP_SCHEMA` | the GraphQL shop proposed by @exponentialcms/commerce, which Exponential does not have (companies, price lists, approval and quotes live only here) |
| `oauth` option, `oidc` option, `mock.oidc.faultNextIdToken(kind)` | the site's OAuth 2 server (code grant with PKCE S256, rotating refresh tokens, social sign-in) and an external OpenID Connect provider with deliberately broken id_tokens, for sign-in tests |
| `mock.notify(userId, notification)`, `ERROR_CODES`, `KERNEL_KINDS`, `RECIPIENT_KINDS`, `webhookBody()` | recipient-only notification events, the error codes, the event kinds, the webhook payload |

### Exponential feature sets it answers

A real site answers these only in Exponential 6.0.15 or later, and only where the site has switched the feature set
on per siteaccess in `rest.ini`; the mock answers them only with its option of the same name, so a test can check
both cases.

| Feature set | Mock option | Switch on a real site |
|---|---|---|
| `forms`: `formsDefinition`, `formsSubmit`, `formsSubmissions` (REST below `/api/content/v1/forms`) | `forms` | `[ApiOperationSettings] EnabledSetList[]=forms` |
| `commerce`: the 15 `commerce.*` operations (REST below `/api/content/v1/commerce`) | `commerce` | `[ApiOperationSettings] EnabledSetList[]=commerce` |
| `notifications`: the recipient-only event `notification.created` on `/api/graphql/subscribe` | `mock.notify()` | `[ApiOperationSettings] EnabledSetList[]=notifications` |

## Configuration

`createMockServer(options)` and `startMockServer(options)` take the same options, all optional; the defaults are those
of a fresh Exponential site. The most used:

| Option | Type | Default | What it is |
|---|---|---|---|
| `schema` | `string` (SDL) | `DEFAULT_SCHEMA` | the site's schema (`exp:graphql:schema`) |
| `classes` | `unknown` (a summary) | read from the schema | `contentClasses` or `exp:graphql:schema --format=summary`, for exact attribute names |
| `site` | `MockSiteData \| SiteBuilder` | the root folder only | the content |
| `siteaccesses` | `MockSiteaccess[]` | one, `site` | what `X-Siteaccess` names: languages, root node, enabled, mutations |
| `keys` | `MockKey[]` | none | API keys (`expk_...`) and OAuth tokens it accepts, with scopes, siteaccesses and user |
| `baseUrl` | `string` | `https://www.example.com` | the scheme and host of addresses in answers |
| `introspection` | `'signed-in' \| 'enabled' \| 'disabled'` | `'signed-in'` | who may read the schema |
| `mutations`, `anonymousMutations`, `anonymousSubscriptions` | `boolean` | `true`, `false`, `false` | graphql.ini switches |
| `persistedQueries`, `persistedQueriesOnly`, `automaticPersistedQueries` | see the reference | none, `'disabled'`, `'signed-in'` | persisted queries |
| `limits` | `MockLimits` | depth 12, complexity 1000, lists 25/100 | query limits |
| `rateLimit` | `MockRateLimits \| false` | 600 / 120 / 3000 per 60 s | rate limits (signed-in, anonymous, public key) |
| `searchEngine` | `'eZSearchEngine' \| 'eZSolr'` | `'eZSearchEngine'` | which engine's rules search follows |
| `now` | `() => Date` | the real clock | a clock of the test |
| `resolvers` | `MockResolvers` | none | resolvers of yours, by type and field |
| `workflow` | function | none | holds (`PENDING`) or cancels a publish |
| `forms`, `commerce` | options or `true` | off (404) | the feature sets of the API contract |
| `collections`, `shop` | options | off | the GraphQL proposals (information collection, shop) |
| `oauth`, `oidc` | options | off (404) | sign-in servers |
| `maxBodyBytes`, `maxMultipartBytes` | `number` | 1 MiB, 32 MiB | the largest body read (413 above) |
| `maxRequests`, `maxEvents`, `maxPersistedQueries`, `maxCachedAnswers`, `maxRateCounters` | `number` | 1000, 10 000, 1000, 1000, 10 000 | memory bounds of a long run |

`startMockServer` adds `port` (default `0`: a free one), `host` (default `127.0.0.1`) and `mock` (a mock you made
already). Every other option (subscriptions, image aliases, preview tokens, uploads, the response cache) is in
[docs/api-reference.md](docs/api-reference.md#exponentialcmsmock-mockserveroptions).

## Errors

The mock answers errors the way a site does; it throws only where a test made a mistake.

| What | When |
|---|---|
| GraphQL `errors[].extensions.code` (`ERROR_CODES`): `PARSE`, `VALIDATION`, `BAD_USER_INPUT`, `DEPTH_LIMIT`, `COMPLEXITY_LIMIT`, `INTROSPECTION_DISABLED`, `DISABLED`, `FORBIDDEN`, `NOT_FOUND`, `INTERNAL`, `PERSISTED_QUERY_NOT_FOUND`, `PERSISTED_QUERY_NOT_SUPPORTED`, `PERSISTED_QUERY_REQUIRED`, `RATE_LIMITED`, `SUBSCRIPTION_LIMIT` | in the answer, as the kernel names them, with `extensions.requestId` |
| `401 {"error":"invalid_token"}` | an unknown key, or one limited to other siteaccesses |
| problem documents (`application/problem+json`, `code`) of the feature sets: `unauthorized`, `forbidden`, `insufficient_scope`, `invalid`, `not_found`, `unknown_field`, `not_api_submittable`, `already_submitted`, `basket_token_invalid`, `basket_token_required`, `basket_gone`, `checkout_running`, `basket_empty`, `no_checkout`, `sign_in_required` | the REST operations of `forms` and `commerce`, in the kernel's order of checks |
| `413`, `405` | a body over `maxBodyBytes`; a method other than GET, HEAD, POST, OPTIONS (and PUT, PATCH, DELETE for the REST operations) |
| `MockApiError` (class) | thrown by a resolver (yours too) to answer one of the codes above; any other error a resolver throws is answered as `INTERNAL` without its message |
| `Error` | `mock.assertRequested()`, `assertNotRequested()` and `assertEvents()` when the requests or events do not match; `mockSite().layout()` for a layout id or identifier that is taken |
| `TypeError` | `classesFromSummary()` for a summary that is not an object |

## What it mirrors

- **Errors** with the kernel's `extensions.code`: `PARSE`, `VALIDATION`, `BAD_USER_INPUT`, `DEPTH_LIMIT`,
  `COMPLEXITY_LIMIT`, `INTROSPECTION_DISABLED`, `DISABLED`, `FORBIDDEN`, `NOT_FOUND`, `INTERNAL`,
  `PERSISTED_QUERY_NOT_FOUND`, `PERSISTED_QUERY_NOT_SUPPORTED`, `PERSISTED_QUERY_REQUIRED`, `RATE_LIMITED`, and
  `extensions.requestId`; `data` is left out when it is null, as the kernel does.
- **Headers**: `X-Exponential-Cache-Tags` (`ez-all`, `c`, `ct`, `s`, `l`, `pl`, `p`, `dq`, computed from what the answer
  shows), `X-GraphQL-Schema`, `X-Request-Id`, `ETag` (and `304` on `If-None-Match`), `Cache-Control`, and
  `X-RateLimit-*` on every answer, refusals included.
- **The response cache** of persisted queries: `X-GraphQL-Cache: MISS`, then `HIT` (`BYPASS` for an answer that is not
  kept), `public, max-age=0, must-revalidate` for anonymous and `private, no-cache` for signed-in answers, expired by
  every change of content.
- **Keys**: `Authorization: Bearer expk_...` from `keys`; an unknown key, or one limited to other siteaccesses,
  answers `401 {"error":"invalid_token"}`; a key in the address is refused; a mutation needs `graphql:write`.
- **Limits**: depth, complexity, body size (413), rate limits (429 `RATE_LIMITED`), open subscriptions (429
  `SUBSCRIPTION_LIMIT`), the stream's maximum duration (280 s) and idle timeout.
- **Faults** for testing retries: `mock.faults.serverError()`, `rateLimit({ retryAfter })`, `shieldChallenge()`,
  `networkError()`, `timeout()`, `delay(ms)`, `respond(status, body)`.
- **Events**: every mutation writes the journal (`mock.events()`); `/api/graphql/subscribe` streams them over SSE with
  `Last-Event-ID`; `mock.webhooks.deliver(urlOrHandler, { secret })` signs them as the kernel does.

It was compared with a real site: `npm run test:contract` with `EXPONENTIAL_CONTRACT_URL` sends the same requests to
the site and to the mock and compares the shapes of the answers, the error codes and the headers.

## What it does not emulate

The mock is built from the kernel's code and compared with a real site (`npm run test:contract`), but it covers what
a front end and its tests need, not the whole of Exponential:

- **Persistence and scale**: everything lives in memory and goes with the process; there is no database, no cluster,
  no file storage. Images and their variations are answered as addresses and sizes; there are no image files behind
  them.
- **The REST API**: of the many feature sets of the API contract only `forms` and `commerce` are answered (and the event
  `notification.created` of `notifications`); every other REST operation, the OpenAPI document and the legacy REST API
  answer 404. GraphQL is the mock's main surface.
- **Rights**: users have simple flags (sections they read, whether they write, whether they see hidden locations), not
  the kernel's roles, policies and limitations.
- **Search**: by words in names and fields, with the rules of the two engines (eZSearchEngine needs a text; eZSolr
  takes filters alone and answers facets), not their relevance or stemming.
- **Workflows, mail and cron jobs**: a workflow is a function of the test (`workflow`); forms report `mailSent` but no
  mail goes out; nothing runs in the background.
- **Pages**: no templates, no rendered site, no administration interface. Rich text is rendered to HTML as the
  GraphQL API answers it.
- **Sign-in**: two-step sign-in, passkeys, consent and the providers' own pages stay on the real site; the OAuth
  server answers `expires_in` but does not expire access tokens; the OIDC provider has no refresh tokens, consent,
  `prompt`, `max_age`, dynamic registration or encrypted tokens.
- **Proposals**: `submitCollection` (information collection over GraphQL) and the GraphQL shop (option `shop`,
  including business customers, price lists, approval and quotes) are proposals of @exponentialcms/forms and
  @exponentialcms/commerce that Exponential does not have; a test that relies on them tests the proposal.

## Runtime compatibility

| Runtime | Supported | Tested in CI |
|---|---|---|
| Node.js 20, 22, 24 | yes | yes (every push, lint, typecheck, tests, build, CommonJS check) |
| Bun | expected (`mock.fetch`; it uses `node:crypto`, which Bun provides) | not tested in CI |
| Deno | expected (`mock.fetch` with the `node:` modules of Deno 2) | not tested in CI |
| Cloudflare Workers (workerd) | no: a test tool, and the OIDC provider needs `node:crypto` key generation | not tested in CI |
| Browsers | no: it needs `node:crypto` (and `node:http` for `startMockServer`); run it in the test runner or as a local HTTP server the browser calls | not tested in CI |

`startMockServer` needs Node.js (`node:http`). TypeScript 5 types ship with both the ESM and the CommonJS build.

## Security

- **Never run it in production or on a public address.** It is a test tool: it signs in with the keys you give it,
  holds no secrets of a real site, and its preview tokens, basket tokens and webhook signatures use secrets of the
  test or random ones per process.
- Use test keys only (`expk_test...`): never copy a real site's API key, OAuth client secret or webhook secret into a
  test fixture or a browser bundle. A browser bundle never needs the mock; a front end under test calls the mock's
  address the way it would call the site.
- `startMockServer` listens on 127.0.0.1 by default. Do not expose it. It builds every request on its own address,
  never on the Host header, answers unknown methods with 405, and stops reading a body over `maxBodyBytes` with 413.
- A multipart request puts files only into its own variables: a path outside `variables`, or one through
  `__proto__`, `constructor` or `prototype`, is ignored.
- Memory is bounded for long runs: the request log, the journal, the stored queries, the cached answers and the rate
  counters keep their newest entries only.
- Rich text is rendered from the stored XML with safe link addresses only (`http`, `https`, `mailto`, `tel`, a path or
  an anchor), as a site renders it, so tests of a front end see the same markup.
- Report a security problem privately (see [CONTRIBUTING.md](CONTRIBUTING.md)), not in a public issue.

## Related packages

- [@exponentialcms/client](https://github.com/se7enxweb/exponentialcms-client): the GraphQL client your tests point at `mock.fetch`.
- [@exponentialcms/api](https://github.com/se7enxweb/exponentialcms-api): the typed REST operations (`forms*`, `commerce*`) the mock answers.
- [@exponentialcms/codegen](https://github.com/se7enxweb/exponentialcms-codegen), [@exponentialcms/query](https://github.com/se7enxweb/exponentialcms-query), [@exponentialcms/write](https://github.com/se7enxweb/exponentialcms-write): tested against the mock in this repository.
- [@exponentialcms/forms](https://github.com/se7enxweb/exponentialcms-forms) and [@exponentialcms/commerce](https://github.com/se7enxweb/exponentialcms-commerce): forms and the shop, whose proposals the mock carries.
- [@exponentialcms/devtools](https://github.com/se7enxweb/exponentialcms-devtools): records what each request did, against the mock or a site.

## Documentation

- [docs/guide.md](docs/guide.md): testing with the mock, every option with examples.
- [docs/api-reference.md](docs/api-reference.md): every export, generated from the source.
- [CHANGELOG.md](CHANGELOG.md).
- Exponential: [doc.exponential.earth](https://doc.exponential.earth/) and [github.com/se7enxweb/exponential](https://github.com/se7enxweb/exponential)
  (the headless API: `doc/eng-us/headless/`).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

### Maintainer notes

- `@exponentialcms/write`, `@exponentialcms/codegen` and `@exponentialcms/datatypes` have no `prepare` script at the
  commits the dev dependencies pin, so an install from Git has no `dist`. The tests then transpile their sources
  (`test/sdk-load.ts`); once those packages build on install, the loader takes their `dist` as it is.
- After changing `schema/default.graphql`, run `node scripts/embed-schema.mjs`; a test checks that the two agree.

## License

Available under the MIT License, the GNU Lesser General Public License v2.1 or later, or the GNU General Public
License v2.0 or later, at your choice: `MIT OR LGPL-2.1-or-later OR GPL-2.0-or-later`.

Copyright (c) 2026 7x (se7enx.com); Copyright (C) Exponential Foundation and 7x. See [LICENSING.md](LICENSING.md)
and the license texts [LICENSE-MIT](LICENSE-MIT), [LICENSE-LGPL-2.1-or-later](LICENSE-LGPL-2.1-or-later) and
[LICENSE-GPL-2.0-or-later](LICENSE-GPL-2.0-or-later).
