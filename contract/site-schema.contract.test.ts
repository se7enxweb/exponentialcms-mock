/**
 * A site's own schema in the mock: EXPONENTIAL_SITE_SDL (the file of `exp:graphql:schema`) and, optionally,
 * EXPONENTIAL_SITE_SUMMARY (`exp:graphql:schema --format=summary`). The mock loads it, fills it with generated
 * content and answers the site's class types; with EXPONENTIAL_CONTRACT_URL of the same site too, the answers of a
 * class fragment are compared with the real site's. Skipped without the variables.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createMockServer, generateContent, mockSite } from '../src/index.js';
import { comparable, shapeDiff, type Shape } from './shape.js';

const sdlFile = process.env['EXPONENTIAL_SITE_SDL'];
const summaryFile = process.env['EXPONENTIAL_SITE_SUMMARY'];
const url = process.env['EXPONENTIAL_CONTRACT_URL']?.replace(/\/+$/, '');
const skip = sdlFile ? false : 'EXPONENTIAL_SITE_SDL is not set';

async function load(): Promise<{ sdl: string; summary: unknown }> {
  const sdl = await readFile(sdlFile ?? '', 'utf8');
  const summary: unknown = summaryFile ? JSON.parse(await readFile(summaryFile, 'utf8')) : undefined;
  return { sdl, summary };
}

async function post(fetchImpl: (input: string, init: RequestInit) => Promise<Response>, base: string, query: string, headers: Record<string, string> = {}): Promise<{ status: number; body: { data?: Record<string, unknown>; errors?: unknown[] } }> {
  const response = await fetchImpl(`${base}/api/graphql`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ query }) });
  return { status: response.status, body: (await response.json()) as { data?: Record<string, unknown>; errors?: unknown[] } };
}

test('the site schema loads and answers, with content generated from its summary', { skip }, async () => {
  const { sdl, summary } = await load();
  const site = summary ? generateContent(summary, { seed: 11, perClass: 2, languages: ['eng-US', 'ger-DE'] }) : mockSite({ languages: ['eng-US'] }).build();
  const mock = createMockServer({ schema: sdl, ...(summary ? { classes: summary } : {}), site, keys: [{ key: 'expk_site_schema' }], siteaccesses: [{ name: 'site', languages: ['eng-US'] }] });
  const classes = await post(mock.fetch, 'https://www.example.com', '{ contentClasses { identifier typeName fields { identifier fieldName datatype graphqlType } } siteaccess { schemaHash } }', { Authorization: 'Bearer expk_site_schema' });
  assert.equal(classes.body.errors, undefined, JSON.stringify(classes.body.errors));
  const described = classes.body.data?.['contentClasses'] as { identifier: string }[];
  assert.ok(described.length > 10, `${described.length} classes`);
  if (summary) {
    assert.equal(described.length, (summary as { classes: unknown[] }).classes.length);
    assert.equal((classes.body.data?.['siteaccess'] as { schemaHash: string }).schemaHash, (summary as { schemaHash: string }).schemaHash);
  }
  const tree = await post(mock.fetch, 'https://www.example.com', '{ node(urlAlias: "") { name children(limit: 5, depth: 3) { totalCount nodes { __typename id name url classIdentifier } } } }');
  assert.equal(tree.body.errors, undefined, JSON.stringify(tree.body.errors));
  if (summary) {
    assert.ok(((tree.body.data?.['node'] as { children: { totalCount: number } }).children.totalCount) > 10);
    // every class type answers its own fields through a fragment
    const types = (summary as { classes: { type: string; fields: { field: string; graphqlType: string }[] }[] }).classes;
    for (const type of types) {
      const scalars = type.fields.filter((f) => /^(String|Int|Float|Boolean|\[String!\]!)$/.test(f.graphqlType)).map((f) => f.field).slice(0, 6);
      if (scalars.length === 0) continue;
      const answer = await post(mock.fetch, 'https://www.example.com', `{ children(parentId: 2, depth: 5, classes: ["${type.type}"], limit: 1) { nodes { name ... on ${type.type} { ${scalars.join(' ')} } } } }`);
      assert.equal(answer.body.errors, undefined, `${type.type}: ${JSON.stringify(answer.body.errors)}`);
    }
  }
  const search = await post(mock.fetch, 'https://www.example.com', '{ search(text: "the", limit: 3) { totalCount engine nodes { name } } }');
  assert.equal(search.body.errors, undefined, JSON.stringify(search.body.errors));
});

test('a class fragment answers in the same shape on the real site and in the mock', { skip: skip || (url ? false : 'EXPONENTIAL_CONTRACT_URL is not set') }, async () => {
  const { sdl, summary } = await load();
  const mock = createMockServer({ schema: sdl, ...(summary ? { classes: summary } : {}), site: summary ? generateContent(summary, { seed: 5, perClass: 2 }) : mockSite().build() });
  const schemaTypes = new Set([...sdl.matchAll(/^type (\w+) implements Content/gm)].map((m) => m[1]));
  // the media site's article, else any class with an image and rich text
  const type = schemaTypes.has('ng_article') ? 'ng_article' : schemaTypes.has('article') ? 'article' : undefined;
  if (!type) return;
  const selection = type === 'ng_article'
    ? 'title teaser_title body { html text } image { url alt width height mimeType variations { alias url width height mimeType } } tags { id keyword url } authors { id name }'
    : 'title intro { html text } body { html }';
  const query = `{ children(parentId: 2, depth: 6, classes: ["${type}"], limit: 1) { totalCount nodes { id name url urlAlias published modified language languages ... on ${type} { ${selection} } } } }`;
  const real = await post((i, init) => fetch(i, init), url ?? '', query);
  const ours = await post(mock.fetch, 'https://www.example.com', query);
  assert.deepEqual(shapeDiff(comparable(real.status, real.body) as unknown as Shape, comparable(ours.status, ours.body) as unknown as Shape), [], `real: ${JSON.stringify(real.body).slice(0, 600)}\nmock: ${JSON.stringify(ours.body).slice(0, 600)}`);
});
