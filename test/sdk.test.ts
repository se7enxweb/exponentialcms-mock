/** The SDK on the mock: the client, the query builder and walk, the writer and the code generator, unchanged. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apiKey, createClient, tagsForEvent } from '@exponentialcms/client';
import { checkSelection, childrenQuery, collectChildren, nodeQuery, searchQuery, walkChildren } from '@exponentialcms/query';
import { createMockServer, generateContent, mockSite } from '../src/index.js';
import { BASE, WRITE_KEY, READ_KEY, clientOf, demoMock } from './helpers.js';
import { loadSdk } from './sdk-load.js';

interface WriteModule {
  createWriter(executor: unknown): {
    createContent(input: Record<string, unknown>, options?: { select?: string }): Promise<{ status: string; contentId: number; nodeId: number; version: number; content: Record<string, unknown> | null }>;
    updateContent(input: Record<string, unknown>, options?: { select?: string }): Promise<{ status: string; version: number }>;
    publishDraft(input: Record<string, unknown>): Promise<{ status: string; content: { name: string } | null }>;
    createPreviewToken(input: Record<string, unknown>): Promise<{ token: string; version: number }>;
    preview<T>(token: string, select?: string): Promise<T>;
    deleteContent(input: Record<string, unknown>): Promise<{ status: string }>;
    restoreContent(input: Record<string, unknown>): Promise<{ status: string; nodeId: number }>;
    moveContent(input: Record<string, unknown>): Promise<{ status: string }>;
    hideContent(input: Record<string, unknown>): Promise<{ status: string }>;
    revealContent(input: Record<string, unknown>): Promise<{ status: string }>;
    addLocation(input: Record<string, unknown>): Promise<{ status: string; nodeId: number }>;
    assignSection(input: Record<string, unknown>): Promise<{ status: string }>;
    setObjectStates(input: Record<string, unknown>): Promise<{ status: string }>;
    translateContent(input: Record<string, unknown>): Promise<{ status: string }>;
    uploadImage(input: Record<string, unknown>): Promise<{ status: string; content: { name: string } | null }>;
    batch(specs: unknown[]): Promise<unknown[]>;
  };
  mutations: Record<string, (input: Record<string, unknown>, select?: string) => unknown>;
}

interface CodegenModule {
  fetchDescription(options: { url: string; apiKey?: string; fetch?: unknown }): Promise<{ classes: { identifier: string; typeName: string; fields: { fieldName: string; datatype: string }[] }[]; schemaHash?: string }>;
  generate(description: unknown): string;
}

test('client: request, execute with cache tags and schema hash, siteaccess and keys', async () => {
  const mock = demoMock();
  const client = createClient({ url: BASE, fetch: mock.fetch, siteaccess: 'ger', auth: apiKey(READ_KEY) });
  const result = await client.execute<{ node: { name: string } }>('{ node(id: 64) { name } }');
  assert.equal(result.data.node.name, 'Über uns');
  assert.equal(result.schemaHash, mock.schemaHash);
  assert.ok(result.cacheTags.includes('c54'));
  assert.equal(result.rateLimit.limit, 600);
  assert.equal(mock.lastRequest?.headers['x-siteaccess'], 'ger');
  assert.equal(mock.lastRequest?.headers['authorization'], `Bearer ${READ_KEY}`);
  // the tags of an event purge what an answer was tagged with
  await clientOf(mock, { key: WRITE_KEY }).request('mutation { updateContent(id: 54, fields: [{ identifier: "name", value: "About us" }]) { status } }');
  const update = mock.events(['update'])[0];
  assert.ok(update);
  // the content's own tags were on the answer; the parent's list (pl2, l2, p2) and search (dq) purge other answers
  const tags = tagsForEvent(update);
  for (const tag of ['c54', 'l64']) assert.ok(tags.includes(tag) && result.cacheTags.includes(tag), tag);
  assert.deepEqual(tags.filter((tag) => !['c54', 'l64'].includes(tag)).sort(), ['dq', 'l2', 'p2', 'p64', 'pl2']);
});

test('query: nodeQuery with children, childrenQuery and searchQuery are valid and answered', async () => {
  const mock = demoMock();
  const client = clientOf(mock);
  const page = nodeQuery({ urlAlias: 'news' }, 'name url').children({ classes: ['article'], sortField: 'PUBLISHED', sortOrder: 'DESC', first: 1 }, 'name ... on article { title intro { text } }');
  const data = await client.request<{ node: { name: string; children: { totalCount: number; pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: { title: string }[] } } }>(page.document, page.variables);
  assert.equal(data.node.name, 'News');
  assert.equal(data.node.children.totalCount, 2);
  assert.equal(data.node.children.pageInfo.hasNextPage, true);
  assert.deepEqual(data.node.children.nodes.map((n) => n.title), ['Second story']);
  const list = childrenQuery(60, { first: 1, after: data.node.children.pageInfo.endCursor }, 'name');
  const next = await client.request<{ children: { nodes: { name: string }[]; pageInfo: { hasNextPage: boolean } } }>(list.document, list.variables);
  assert.deepEqual(next.children.nodes.map((n) => n.name), ['Hello world']);
  assert.equal(next.children.pageInfo.hasNextPage, false);
  const search = searchQuery({ text: 'story', classes: ['article'], facets: ['class'], limit: 5 }, 'name');
  const found = await client.request<{ search: { totalCount: number; engine: string; facets: unknown[] } }>(search.document, search.variables);
  assert.equal(found.search.totalCount, 2);
  assert.deepEqual(found.search.facets, []);
  assert.equal(checkSelection('name'), 'name');
});

test('query: walkChildren reads every page with cursors, and stops on a broken page', async () => {
  const site = mockSite();
  site.folder({ name: 'Many' }, (many) => {
    for (let i = 1; i <= 23; i++) many.article({ title: `Item ${String(i).padStart(2, '0')}` }, (item) => item.image({ name: `Picture ${i}` }));
  });
  const mock = createMockServer({ site });
  const client = clientOf(mock);
  const nodes = await collectChildren<{ name: string }>(client, { parentId: 60, selection: 'name', pageSize: 5, depth: 2 });
  assert.equal(nodes.length, 46);
  assert.equal(new Set(nodes.map((n) => n.id)).size, 46);
  assert.equal(mock.findRequests({ operationName: 'ExponentialWalkChildren' }).length, 10);
  const articles = await collectChildren(client, { parentId: 60, selection: 'name', pageSize: 10, classes: ['article'], sortField: 'NAME', sortOrder: 'DESC' });
  assert.equal(articles.length, 23);
  assert.equal(articles[0]?.['name'], 'Item 23');
  // a network failure in the middle makes the walk throw: a loader must not delete what it did not see
  mock.faults.networkError({ times: 3, match: (request) => request.url.includes('api/graphql') && mock.requests.length > 15 });
  await assert.rejects(async () => {
    for await (const node of walkChildren(client, { parentId: 60, selection: 'name', pageSize: 5 })) void node;
  });
});

test('write: every mutation of the writer against the mock', async () => {
  const { createWriter, mutations } = await loadSdk<WriteModule>('write');
  const mock = demoMock();
  const writer = createWriter(clientOf(mock, { key: WRITE_KEY }));
  const created = await writer.createContent({ parentId: 60, classIdentifier: 'article', fields: { title: 'Written', intro: '<?xml version="1.0"?><section><paragraph>Intro</paragraph></section>' } });
  assert.equal(created.status, 'PUBLISHED');
  assert.deepEqual(created.content, { id: created.contentId, name: 'Written', url: 'https://www.example.com/news/written' });
  const draft = await writer.updateContent({ id: created.contentId, fields: [{ identifier: 'title', value: 'Rewritten' }], publish: false });
  assert.deepEqual([draft.status, draft.version], ['DRAFT', 2]);
  const token = await writer.createPreviewToken({ id: created.contentId });
  assert.equal(token.version, 2);
  const anonymousWriter = createWriter(clientOf(mock));
  assert.deepEqual(await anonymousWriter.preview(token.token, 'name'), { name: 'Rewritten' });
  assert.equal((await writer.publishDraft({ id: created.contentId, version: 2 })).content?.name, 'Rewritten');
  assert.equal((await writer.translateContent({ id: created.contentId, language: 'ger-DE', fields: { title: 'Umgeschrieben' } })).status, 'PUBLISHED');
  assert.equal((await writer.moveContent({ nodeId: created.nodeId, newParentId: 64 })).status, 'DONE');
  assert.equal((await writer.hideContent({ nodeId: created.nodeId })).status, 'DONE');
  assert.equal((await writer.revealContent({ nodeId: created.nodeId })).status, 'DONE');
  assert.equal((await writer.addLocation({ id: created.contentId, parentId: 60 })).status, 'DONE');
  assert.equal((await writer.assignSection({ nodeId: created.nodeId, sectionId: 3, scope: 'object' })).status, 'DONE');
  assert.equal((await writer.setObjectStates({ id: created.contentId, states: ['review/approved'] })).status, 'DONE');
  assert.equal((await writer.deleteContent({ id: created.contentId })).status, 'TRASHED');
  const restored = await writer.restoreContent({ id: created.contentId });
  assert.equal(restored.status, 'PUBLISHED');
  const upload = await writer.uploadImage({ parentId: 2, file: new File([new Uint8Array(10)], 'photo.jpg', { type: 'image/jpeg' }), name: 'Photo' });
  assert.deepEqual([upload.status, upload.content?.name], ['PUBLISHED', 'Photo']);
  const batch = await writer.batch([mutations['hideContent']?.({ nodeId: 61 }), mutations['revealContent']?.({ nodeId: 61 })]);
  assert.deepEqual(batch.map((b) => (b as { status: string }).status), ['DONE', 'DONE']);
  assert.deepEqual(
    mock.events(['mutation']).map((e) => e.mutation),
    ['createContent', 'updateContent', 'createPreviewToken', 'publishDraft', 'translateContent', 'moveContent', 'hideContent', 'revealContent', 'addLocation', 'assignSection', 'setObjectStates', 'deleteContent', 'restoreContent', 'uploadImage', 'hideContent', 'revealContent'],
  );
});

test('codegen: fetchDescription reads contentClasses from the mock, generate writes the types', async () => {
  const { fetchDescription, generate } = await loadSdk<CodegenModule>('codegen');
  const mock = demoMock({ introspection: 'signed-in' });
  await assert.rejects(fetchDescription({ url: BASE, fetch: mock.fetch }), /INTROSPECTION_DISABLED/);
  const description = await fetchDescription({ url: BASE, apiKey: READ_KEY, fetch: mock.fetch });
  assert.deepEqual(description.classes.map((c) => c.identifier), ['folder', 'article', 'image', 'user', 'feedback_form']);
  assert.equal(description.schemaHash, mock.schemaHash);
  const source = generate(description);
  assert.match(source, /export interface Article extends Exp\.ContentBase|export interface article extends Exp\.ContentBase/);
  assert.match(source, new RegExp(`SCHEMA_HASH = "${mock.schemaHash}"`));
});

test('codegen and generateContent agree: a mock from a summary describes the same classes back', async () => {
  const { fetchDescription } = await loadSdk<CodegenModule>('codegen');
  const summary = {
    schemaHash: 'aaaaaaaaaaaa',
    classes: [
      { identifier: 'folder', type: 'folder', name: 'Folder', container: true, fields: [{ attribute: 'name', field: 'name_field', datatype: 'ezstring', required: true, graphqlType: 'String' }] },
    ],
  };
  const mock = createMockServer({ classes: summary, site: generateContent(summary, { perClass: 2 }), keys: [{ key: READ_KEY }] });
  const description = await fetchDescription({ url: BASE, apiKey: READ_KEY, fetch: mock.fetch });
  assert.equal(description.schemaHash, 'aaaaaaaaaaaa');
  assert.deepEqual(description.classes.find((c) => c.identifier === 'folder')?.fields.map((f) => [f.fieldName, f.datatype]), [['name_field', 'ezstring']]);
});
