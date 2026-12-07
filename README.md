# @exponentialcms/mock

[![CI](https://github.com/se7enxweb/exponentialcms-mock/actions/workflows/ci.yml/badge.svg)](https://github.com/se7enxweb/exponentialcms-mock/actions/workflows/ci.yml) [![Live integration](https://github.com/se7enxweb/exponentialcms-mock/actions/workflows/live.yml/badge.svg)](https://github.com/se7enxweb/exponentialcms-mock/actions/workflows/live.yml) [![License: MIT OR LGPL-2.1-or-later OR GPL-2.0-or-later](https://img.shields.io/badge/license-MIT%20OR%20LGPL--2.1--or--later%20OR%20GPL--2.0--or--later-blue)](LICENSING.md) ![npm: not published yet](https://img.shields.io/badge/npm-not%20published%20yet-lightgrey)

An in-memory mock of the GraphQL API of the [Exponential CMS](https://github.com/se7enxweb/exponential), for unit and
end-to-end tests of apps and of the SDK packages. It runs real GraphQL (graphql-js) against the schema of a site, so a
query that a real site refuses is refused here too, with the same error codes, and it answers from a content tree in
memory: lookups by id, remote id, path and URL alias, lists with cursors, search, languages, rights, drafts and preview
tokens, the mutations, cache tags, persisted queries, API keys, rate limits, subscriptions over SSE and signed
webhooks. TypeScript, ESM and CommonJS, Node 20+, one runtime dependency (`graphql`).

> Status: 1.0.0, not published yet. Optional peer: `@exponentialcms/client` (the mock runs without it; your tests use it as the client).

> New here? The [5-minute Hello World](https://github.com/se7enxweb/create-exponentialcms/blob/main/docs/getting-started.md) runs Exponential 6 in a container and puts a typed query on a page.

```sh
npm install --save-dev @exponentialcms/mock @exponentialcms/client
```

## Quick start

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, apiKey } from '@exponentialcms/client';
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
start it over HTTP:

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

## API

| Export | What it does |
|---|---|
| `createMockServer(options)` | the mock: `fetch`, `handle(request)`, `requests`, `lastRequest`, `events()`, `faults`, `webhooks`, `reset()`, `store`, assertions |
| `startMockServer(options)` | the same over node:http: `{ mock, url, port, close() }` |
| `mockSite(options)`, `exampleSite()` | the fixture builder, and a ready-made site |
| `generateContent(summary, options)` | deterministic content for every class of a summary |
| `DEFAULT_SCHEMA` (`schema/default.graphql`) | the compact default schema: the roots, Content, Location, lists, search, the value types, folder, article, image, user |
| `classesFromSchema(schema)`, `classesFromSummary(summary)` | the classes of a schema or a summary |
| `MockApiError(code, message, extensions?)` | an error with a kernel code (and more extensions), for resolvers of yours |
| `mock.collections(contentId?)`, `validateCollectedValue(field, value)` | information collection (`submitCollection`, a proposed kernel piece): what was stored, the datatype rules |
| `mock.forms`, option `forms` | the feature set `forms` of the API contract (`formsDefinition`, `formsSubmit`, `formsSubmissions`): hidden fields, `apiSubmittable`, 409 `not_api_submittable` |
| `mock.commerce`, option `commerce`, `mock.commerceOrders()`, `mock.completeCommercePayment(orderId)` | the feature set `commerce` of the API contract (kernel PRs #420 and #422, the `commerce*` operations of @exponentialcms/api): products with prices, the basket with signed tokens (`X-Exponential-Basket`), checkout to the payment gateway's https page, the customer's orders, the wish list, every problem of the kernel (`basket_token_invalid`, `basket_token_required`, `basket_gone`, `checkout_running`, `basket_empty`, `no_checkout`, `sign_in_required`, `insufficient_scope`, `invalid`) |
| `shop` option, `mock.shopOrders()`, `mock.offerQuote(id, prices, validUntil)`, `SHOP_SCHEMA` | the shop of the GraphQL proposal of @exponentialcms/commerce (B2B has no kernel PR: companies, price lists, approval, quotes live only here): prices, baskets with tokens, checkout, orders scoped to the caller, companies, approval, quotes |
| `oauth` option (`clients`, `users`, `scopes`, `accessTokenSeconds`, `codeSeconds`, `social`) | the site's OAuth 2 server for sign-in tests: the login form at `/oauth/authorize` (also `/<siteaccess>/oauth/authorize`), `POST /api/auth/v1/oauth/token` with the code grant (PKCE S256 required, codes single use) and rotating refresh tokens; like 6.0.15 no `token_type` and plain-text errors; its tokens are OAuth tokens of the user at the GraphQL endpoint. `social` (`{ google: 'editor' }`): the page `/user2fa/oauth/<provider>?RedirectURI=<path>` signs that user in to a site session (HttpOnly cookie) and goes on to the path, and the authorization view then answers with a code without its form. Two-step sign-in, consent and the providers' own pages stay on the real site |
| `oidc` option (`clients`, `users`, `tokenSeconds`, `codeSeconds`), `mock.oidc.faultNextIdToken(kind)` | an external OpenID Connect provider for sign-in tests, issuer `<mock url>/oidc`: discovery, JWKS (RS256), a login form, the code grant with an RS256 id_token carrying the request's nonce, UserInfo, revocation. `faultNextIdToken('signature' \| 'nonce' \| 'audience' \| 'expired' \| 'issuer')` makes the next id_token wrong in that one way, for testing that an app refuses it |
| `ERROR_CODES`, `KERNEL_KINDS`, `webhookBody()` | the error codes, the event kinds, the webhook payload |

Options of `createMockServer` (all optional): `schema`, `classes`, `site`, `siteaccesses`, `keys`, `baseUrl`,
`introspection`, `mutations`, `anonymousMutations`, `anonymousSubscriptions`, `persistedQueries`,
`persistedQueriesEnabled`, `automaticPersistedQueries`, `persistedQueriesOnly`, `limits`, `rateLimit`, `cacheTags`,
`imageAliases`, `imageAliasList`, `searchEngine`, `schemaHash`, `now`, `previewSecret`, `previewTokenTtl`,
`uploadFromUrlHosts`, `tagsRead`, `workflow`, `resolvers`, `collections`, `forms`, `commerce`, `shop`, `oauth`, `oidc`, `heartbeatSeconds`, `subscriptionMaxDuration` (280),
`subscriptionIdleTimeout`, `maxSubscriptions` (200), `maxSubscriptionsPerUser` (5), `maxSubscriptionsPerAddress` (10),
`maxBodyBytes` (1 MiB), `maxMultipartBytes` (32 MiB), `responseCache`, `responseCacheTtl`, and the memory bounds
`maxRequests` (1000), `maxEvents` (10 000), `maxPersistedQueries` (1000), `maxCachedAnswers` (1000), `maxRateCounters`
(10 000).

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

## Security

- The mock is a test tool: it signs in with the keys you give it, holds no secrets of a real site, and its preview
  tokens and webhook signatures use secrets of the test.
- `startMockServer` listens on 127.0.0.1 by default. Do not expose it. It builds every request on its own address,
  never on the Host header, answers methods other than GET, HEAD, POST and OPTIONS with 405, and stops reading a body
  over `maxBodyBytes` with 413.
- A multipart request puts files only into its own variables: a path outside `variables`, or one through
  `__proto__`, `constructor` or `prototype`, is ignored.
- Memory is bounded for long runs: the request log, the journal, the stored queries, the cached answers and the rate
  counters keep their newest entries only.
- Rich text is rendered from the stored XML with safe link addresses only (`http`, `https`, `mailto`, `tel`, a path or
  an anchor), as a site renders it, so tests of a front end see the same markup.

More in [docs/guide.md](docs/guide.md).

## Maintainer notes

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
