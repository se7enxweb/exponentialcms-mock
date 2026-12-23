import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExponentialGraphQLError } from '@exponentialcms/client';
import { BASE, READ_KEY, clientOf, codes, demoMock, post } from './helpers.js';

interface Node {
  id: number;
  name: string;
  url: string | null;
  urlAlias: string | null;
}

test('node by id, remote id, path and URL alias; the root by "" and "/"', async () => {
  const mock = demoMock();
  const client = clientOf(mock);
  const data = await client.request<Record<string, Node | null>>(`{
    byId: node(id: 61) { id name url urlAlias }
    byRemote: node(remoteId: "mock-node-61") { id }
    byPath: node(path: "/1/2/60/61/") { id }
    byAlias: node(urlAlias: "news/hello-world") { id }
    root: node(urlAlias: "") { id name urlAlias url }
    slash: node(urlAlias: "/") { id }
    missing: node(id: 999) { id }
    badPath: node(path: "/1/61/") { id }
  }`);
  assert.deepEqual(data['byId'], { id: 51, name: 'Hello world', url: `${BASE}/news/hello-world`, urlAlias: 'news/hello-world' });
  assert.equal(data['byRemote']?.id, 51);
  assert.equal(data['byPath']?.id, 51);
  assert.equal(data['byAlias']?.id, 51);
  assert.deepEqual(data['root'], { id: 1, name: 'Home', urlAlias: '', url: `${BASE}/` });
  assert.equal(data['slash']?.id, 1);
  assert.equal(data['missing'], null);
  assert.equal(data['badPath'], null);
});

test('node needs exactly one way to find it: BAD_USER_INPUT with path and the null field kept', async () => {
  const mock = demoMock();
  for (const query of ['{ node { id } }', '{ node(id: 2, urlAlias: "x") { id } }']) {
    const { status, json } = await post(mock, { query });
    assert.equal(status, 200);
    assert.deepEqual(json['data'], { node: null });
    const error = (json['errors'] as Record<string, unknown>[])[0];
    assert.equal(error?.['message'], 'node needs exactly one of id, remoteId, path and urlAlias.');
    assert.deepEqual(error?.['path'], ['node']);
    assert.deepEqual(error?.['locations'], [{ line: 1, column: 3 }]);
    assert.equal((error?.['extensions'] as Record<string, unknown>)['code'], 'BAD_USER_INPUT');
  }
});

test('content by id or remote id answers the main location; a class field needs its fragment', async () => {
  const mock = demoMock();
  const client = clientOf(mock);
  const data = await client.request<{ content: Record<string, unknown> }>(`{
    content(remoteId: "hello") {
      id classIdentifier className mainLanguage languages language sectionId ownerId ownerName published
      location { id parentId depth pathString hidden invisible priority urlAlias }
      mainLocation { id } locations { id }
      parent { name }
      ... on article { title intro { text html excerpt(length: 10) } body { html text } image { name ... on image { image { url(alias: "small") width(alias: "small") height(alias: "small") alt } } } }
    }
  }`);
  const content = data.content;
  assert.equal(content['id'], 51);
  assert.equal(content['classIdentifier'], 'article');
  assert.equal(content['className'], 'Article');
  assert.deepEqual(content['languages'], ['eng-GB']);
  assert.equal(content['ownerName'], 'Administrator User');
  assert.equal(content['published'], '2026-01-01T12:00:00+00:00');
  assert.deepEqual(content['location'], { id: 61, parentId: 60, depth: 3, pathString: '/1/2/60/61/', hidden: false, invisible: false, priority: 0, urlAlias: 'news/hello-world' });
  assert.deepEqual(content['parent'], { name: 'News' });
  assert.deepEqual(content['intro'], { text: 'The first story of the site.', html: '<p>The first story of the site.</p>', excerpt: 'The first…' });
  assert.deepEqual(content['body'], {
    html: '<p>Body with <strong>markup</strong> and a <a href="https://example.org/">link</a>.</p>',
    text: 'Body with markup and a link.',
  });
  const image = content['image'] as { name: string; image: Record<string, unknown> };
  assert.equal(image.name, 'Harbour');
  assert.equal(image.image['width'], 100);
  assert.equal(image.image['height'], 75);
  assert.equal(image.image['alt'], 'Boats in the harbour');
  assert.match(String(image.image['url']), /^https:\/\/www\.example\.com\/var\/site\/storage\/images\/harbour\/5503-1-eng-GB\/harbour_small\.jpg$/);

  const invalid = await post(mock, { query: '{ content(id: 51) { title } }' });
  assert.deepEqual(codes(invalid.json), ['VALIDATION']);
  assert.match(String((invalid.json['errors'] as { message: string }[])[0]?.message), /Cannot query field "title" on type "Content"/);
  assert.equal(invalid.json['data'], undefined);
});

test('image variations, the default alias list, and an unknown alias as BAD_USER_INPUT', async () => {
  const mock = demoMock();
  const client = clientOf(mock);
  const data = await client.request<{ node: { image: { variations: { alias: string; width: number }[]; url: string; mimeType: string } } }>(
    '{ node(id: 65) { ... on image { image { url mimeType variations { alias width height } } } } }',
  );
  assert.deepEqual(data.node.image.variations.map((v) => [v.alias, v.width]), [['small', 100], ['medium', 200], ['large', 1066]]);
  assert.match(data.node.image.url, /harbour\.jpg$/);
  assert.equal(data.node.image.mimeType, 'image/jpeg');
  const { json } = await post(mock, { query: '{ node(id: 65) { ... on image { image { url(alias: "huge") } } } }' });
  assert.deepEqual(codes(json), ['BAD_USER_INPUT']);
  assert.deepEqual((json['errors'] as { path: unknown[] }[])[0]?.path, ['node', 'image', 'url']);
  assert.deepEqual(json['data'], { node: { image: { url: null } } });
});

test('children: limit and offset, cursors, totalCount, sort of the parent and asked for, classes and depth', async () => {
  const mock = demoMock();
  const client = clientOf(mock);
  type Page = { children: { totalCount: number; nodes: { name: string }[]; edges: { cursor: string }[]; pageInfo: { hasNextPage: boolean; hasPreviousPage: boolean; startCursor: string | null; endCursor: string | null } } };
  const first = await client.request<Page>('{ children(parentId: 2, limit: 2) { totalCount nodes { name } edges { cursor } pageInfo { hasNextPage hasPreviousPage startCursor endCursor } } }');
  // Staff only is in a section the anonymous user may not read
  assert.equal(first.children.totalCount, 3);
  assert.deepEqual(first.children.nodes.map((n) => n.name), ['News', 'About']);
  assert.deepEqual(first.children.edges.map((e) => e.cursor), ['ZXhwOjA=', 'ZXhwOjE=']);
  assert.deepEqual(first.children.pageInfo, { hasNextPage: true, hasPreviousPage: false, startCursor: 'ZXhwOjA=', endCursor: 'ZXhwOjE=' });
  const next = await client.request<Page>('query ($after: String) { children(parentId: 2, first: 2, after: $after) { nodes { name } pageInfo { hasNextPage hasPreviousPage startCursor endCursor } totalCount edges { cursor } } }', { after: 'ZXhwOjE=' });
  assert.deepEqual(next.children.nodes.map((n) => n.name), ['Harbour']);
  assert.deepEqual(next.children.pageInfo, { hasNextPage: false, hasPreviousPage: true, startCursor: 'ZXhwOjI=', endCursor: 'ZXhwOjI=' });
  const offset = await client.request<Page>('{ children(parentId: 2, limit: 1, offset: 1) { nodes { name } pageInfo { hasPreviousPage } totalCount edges { cursor } } }');
  assert.deepEqual(offset.children.nodes.map((n) => n.name), ['About']);
  assert.deepEqual(offset.children.edges.map((e) => e.cursor), ['ZXhwOjE=']);

  // News sorts its children by PUBLISHED DESC; the hidden article is left out
  const news = await client.request<Page>('{ children(parentId: 60) { nodes { name } totalCount pageInfo { hasNextPage } edges { cursor } } }');
  assert.deepEqual(news.children.nodes.map((n) => n.name), ['Second story', 'Hello world']);
  const byName = await client.request<Page>('{ children(parentId: 60, sortField: NAME) { nodes { name } totalCount pageInfo { hasNextPage } edges { cursor } } }');
  assert.deepEqual(byName.children.nodes.map((n) => n.name), ['Hello world', 'Second story']);
  const deep = await client.request<Page>('{ children(parentId: 2, depth: 2, classes: ["article"], sortField: PUBLISHED, sortOrder: ASC) { totalCount nodes { name } pageInfo { hasNextPage } edges { cursor } } }');
  assert.deepEqual(deep.children.nodes.map((n) => n.name), ['Hello world', 'Second story']);
  const unknownClass = await client.request<Page>('{ children(parentId: 2, classes: ["nosuch"]) { totalCount nodes { name } pageInfo { hasNextPage } edges { cursor } } }');
  assert.equal(unknownClass.children.totalCount, 0);
  const missing = await client.request<Page>('{ children(parentId: 999) { totalCount nodes { name } pageInfo { hasNextPage } edges { cursor } } }');
  assert.equal(missing.children.totalCount, 0);

  await assert.rejects(client.request('{ children(parentId: 2, first: 1, after: "bogus") { totalCount } }'), (error: unknown) => {
    assert.ok(error instanceof ExponentialGraphQLError);
    assert.deepEqual(error.codes, ['BAD_USER_INPUT']);
    assert.equal(error.errors[0]?.message, 'The cursor of after is not one this API gave.');
    return true;
  });
});

test('lists are capped at MaxListLimit and default to DefaultListLimit', async () => {
  const mock = demoMock({ limits: { defaultListLimit: 1, maxListLimit: 2 } });
  const client = clientOf(mock);
  const data = await client.request<{ a: { nodes: unknown[] }; b: { nodes: unknown[] } }>('{ a: children(parentId: 2) { nodes { id } } b: children(parentId: 2, limit: 50) { nodes { id } } }');
  assert.equal(data.a.nodes.length, 1);
  assert.equal(data.b.nodes.length, 2);
});

test('cache tags name what the answer shows, as the kernel names them', async () => {
  const mock = demoMock();
  const client = clientOf(mock);
  const node = await client.execute('{ node(id: 60) { name children(limit: 1) { nodes { name } } } }');
  assert.deepEqual(node.cacheTags, ['ez-all', 'c50', 'ct1', 's1', 'l60', 'pl2', 'p2', 'p60', 'pl60', 'c52', 'ct2', 'l62', 'p62']);
  const count = await client.execute('{ children(parentId: 60) { totalCount } }');
  assert.deepEqual(count.cacheTags, ['ez-all', 'pl60']);
  const deep = await client.execute('{ children(parentId: 2, depth: 2, limit: 1) { totalCount } }');
  assert.deepEqual(deep.cacheTags, ['ez-all', 'pl2', 'p2']);
  const search = await client.execute('{ search(text: "pasta") { nodes { name } } }');
  assert.deepEqual(search.cacheTags, ['ez-all', 'dq', 'c52', 'ct2', 's1', 'l62', 'pl60', 'p2', 'p60', 'p62']);
  const meta = await client.execute('{ siteaccess { name } }');
  assert.deepEqual(meta.cacheTags, ['ez-all']);
  assert.equal(meta.schemaHash, mock.schemaHash);
  assert.match(meta.requestId ?? '', /^[0-9a-f]{16}$/);
});

test('search: words over names and text fields, filters, BAD_USER_INPUT without either, empty facets', async () => {
  const mock = demoMock();
  const client = clientOf(mock);
  type Result = { search: { totalCount: number; engine: string; facets: unknown[]; nodes: { name: string }[] } };
  const found = await client.request<Result>('{ search(text: "pasta market", facets: ["class"]) { totalCount engine facets { field } nodes { name } } }');
  assert.deepEqual(found.search, { totalCount: 1, engine: 'eZSearchEngine', facets: [], nodes: [{ name: 'Second story' }] });
  const text = await client.request<Result>('{ search(text: "story", classes: ["article"], subtree: [60]) { totalCount engine facets { field } nodes { name } } }');
  // the hidden article is not found
  assert.deepEqual(text.search.nodes.map((n) => n.name).sort(), ['Hello world', 'Second story']);
  const dated = await client.request<Result>('{ search(text: "story", publishedAfter: "2026-01-01T12:30:00+00:00") { totalCount engine facets { field } nodes { name } } }');
  assert.deepEqual(dated.search.nodes.map((n) => n.name), ['Second story']);
  const filterOnly = await client.request<Result>('{ search(classes: ["article"]) { totalCount engine facets { field } nodes { name } } }');
  assert.equal(filterOnly.search.totalCount, 0);
  const { json } = await post(mock, { query: '{ search(limit: 2) { totalCount } }' });
  assert.deepEqual(codes(json), ['BAD_USER_INPUT']);
  assert.equal((json['errors'] as { message: string }[])[0]?.message, 'search needs a text or a filter (classes, subtree, sections, publishedAfter, publishedBefore).');
  assert.equal(json['data'], undefined);

  const solr = demoMock({ searchEngine: 'eZSolr' });
  const faceted = await clientOf(solr).request<{ search: { totalCount: number; facets: { field: string; values: { value: string; count: number }[] }[] } }>(
    '{ search(classes: ["article", "folder"], facets: ["class"]) { totalCount facets { field values { value name count } } } }',
  );
  assert.equal(faceted.search.totalCount, 5);
  assert.deepEqual(faceted.search.facets[0]?.values.map((v) => [v.value, v.count]), [['folder', 3], ['article', 2]]);
});

test('languages: the siteaccess decides, language asks for another, and falls back when there is none', async () => {
  const mock = demoMock();
  const english = clientOf(mock);
  const german = clientOf(mock, { siteaccess: 'ger' });
  type N = { node: { name: string; language: string; languages: string[]; mainLanguage: string } };
  const q = '{ node(id: 64) { name language languages mainLanguage } }';
  assert.deepEqual((await english.request<N>(q)).node, { name: 'About', language: 'eng-GB', languages: ['eng-GB', 'ger-DE'], mainLanguage: 'eng-GB' });
  assert.equal((await german.request<N>(q)).node.name, 'Über uns');
  assert.equal((await english.request<N>('{ node(id: 64, language: "ger-DE") { name language languages mainLanguage } }')).node.language, 'ger-DE');
  const fallback = await german.request<N>('{ node(id: 60, language: "ger-DE") { name language languages mainLanguage } }');
  assert.equal(fallback.node.language, 'eng-GB');
  const translations = await english.request<{ translations: { code: string; name: string }[] }>('{ translations { code name } }');
  assert.deepEqual(translations.translations, [{ code: 'eng-GB', name: 'English (United Kingdom)' }, { code: 'ger-DE', name: 'German' }]);
});

test('siteaccess, currentUser, and a siteaccess with another root node', async () => {
  const mock = demoMock();
  const data = await clientOf(mock).request<Record<string, unknown>>('{ siteaccess { name languages rootNodeId schemaHash } currentUser { id login name anonymous signedInBy } }');
  assert.deepEqual(data['siteaccess'], { name: 'site', languages: ['eng-GB'], rootNodeId: 2, schemaHash: mock.schemaHash });
  assert.deepEqual(data['currentUser'], { id: 10, login: null, name: 'Anonymous User', anonymous: true, signedInBy: 'anonymous' });
  const signed = await clientOf(mock, { key: READ_KEY }).request<{ currentUser: Record<string, unknown> }>('{ currentUser { id login name anonymous signedInBy } }');
  assert.deepEqual(signed.currentUser, { id: 14, login: 'admin', name: 'Administrator User', anonymous: false, signedInBy: 'apikey' });
  const token = await clientOf(mock, { key: 'oauth-token-1' }).request<{ currentUser: { signedInBy: string } }>('{ currentUser { signedInBy } }');
  assert.equal(token.currentUser.signedInBy, 'token');
  const news = await clientOf(mock, { siteaccess: 'news' }).request<{ node: { id: number; urlAlias: string; url: string } }>('{ node(urlAlias: "hello-world") { id urlAlias url } }');
  assert.deepEqual(news.node, { id: 51, urlAlias: 'hello-world', url: `${BASE}/hello-world` });
  const unknown = await clientOf(mock, { siteaccess: 'nosuch' }).request<{ siteaccess: { name: string } }>('{ siteaccess { name } }');
  assert.equal(unknown.siteaccess.name, 'site');
});

test('rights: hidden locations and sections the user may not read are null and left out', async () => {
  const mock = demoMock();
  const anonymous = clientOf(mock);
  const signed = clientOf(mock, { key: READ_KEY });
  const q = '{ hidden: node(id: 63) { id } staff: node(id: 66) { id } }';
  assert.deepEqual(await anonymous.request(q), { hidden: null, staff: null });
  assert.deepEqual(await signed.request(q), { hidden: null, staff: { id: 56 } });
});

test('contentClasses: INTROSPECTION_DISABLED for anonymous requests with signed-in, the classes for a key', async () => {
  const mock = demoMock({ introspection: 'signed-in' });
  const { json } = await post(mock, { query: '{ contentClasses { identifier } }' });
  assert.deepEqual(codes(json), ['INTROSPECTION_DISABLED']);
  assert.deepEqual((json['errors'] as { path: unknown[] }[])[0]?.path, ['contentClasses']);
  const classes = await clientOf(mock, { key: READ_KEY }).request<{ contentClasses: { identifier: string; typeName: string; container: boolean; fields: { identifier: string; fieldName: string; datatype: string; graphqlType: string; required: boolean }[] }[] }>(
    '{ contentClasses(identifiers: ["folder", "article"]) { identifier typeName container fields { identifier fieldName datatype graphqlType required } } }',
  );
  assert.deepEqual(classes.contentClasses.map((c) => c.identifier), ['folder', 'article']);
  const name = classes.contentClasses[0]?.fields[0];
  assert.deepEqual(name, { identifier: 'name', fieldName: 'name_field', datatype: 'ezstring', graphqlType: 'String', required: true });
  const image = classes.contentClasses[1]?.fields.find((f) => f.identifier === 'image');
  assert.equal(image?.graphqlType, 'Content');
  assert.equal(image?.datatype, 'ezobjectrelation');
  const open = await clientOf(demoMock()).request<{ contentClasses: unknown[] }>('{ contentClasses { identifier } }');
  assert.equal(open.contentClasses.length, 5);
});

test('introspection, depth and complexity are checked before the query runs', async () => {
  const mock = demoMock({ introspection: 'signed-in' });
  const schema = await post(mock, { query: '{ __schema { queryType { name } } }' });
  assert.deepEqual(codes(schema.json), ['INTROSPECTION_DISABLED']);
  assert.equal(schema.headers.get('X-Exponential-Cache-Tags'), 'ez-all');
  const typename = await post(mock, { query: '{ node(id: 2) { __typename } }' });
  assert.deepEqual(typename.json['data'], { node: { __typename: 'folder' } });
  const keyed = await post(mock, { query: '{ __type(name: "Content") { name } }' }, { Authorization: `Bearer ${READ_KEY}` });
  assert.deepEqual(keyed.json['data'], { __type: { name: 'Content' } });

  const deep = (levels: number): string => `{ node(id: 2) {${' parent {'.repeat(levels)} id${' }'.repeat(levels)} } }`;
  assert.equal(codes((await post(mock, { query: deep(12) })).json).length, 0);
  const tooDeep = await post(mock, { query: deep(13) });
  assert.deepEqual(codes(tooDeep.json), ['DEPTH_LIMIT']);
  assert.equal((tooDeep.json['errors'] as { message: string }[])[0]?.message, 'The query is 13 levels deep; at most 12 are allowed.');

  const complex = await post(mock, { query: '{ children(parentId: 2, first: 100) { nodes { children(first: 100) { nodes { id name } } } } }' });
  assert.deepEqual(codes(complex.json), ['COMPLEXITY_LIMIT']);
  assert.equal((complex.json['errors'] as { message: string }[])[0]?.message, 'The query has a complexity of 30201; at most 1000 is allowed.');
});

test('errors: PARSE without tags, VALIDATION with ez-all, a wrong variable as VALIDATION', async () => {
  const mock = demoMock();
  const parsed = await post(mock, { query: '{ node(id: 2 { id } }' });
  assert.deepEqual(codes(parsed.json), ['PARSE']);
  assert.equal(parsed.headers.get('X-Exponential-Cache-Tags'), null);
  assert.ok(parsed.headers.get('X-GraphQL-Schema'));
  const invalid = await post(mock, { query: '{ node(id: 2) { nme } }' });
  assert.equal((invalid.json['errors'] as { message: string }[])[0]?.message, 'Cannot query field "nme" on type "Content". Did you mean "name"?');
  assert.equal(invalid.headers.get('X-Exponential-Cache-Tags'), 'ez-all');
  const variable = await post(mock, { query: 'query ($id: Int) { node(id: $id) { id } }', variables: { id: 'x' } });
  assert.deepEqual(codes(variable.json), ['VALIDATION']);
  const extension = (await post(mock, { query: '{ siteaccess { name } }' })).json['extensions'] as Record<string, unknown>;
  assert.deepEqual(Object.keys(extension), ['requestId', 'schemaHash']);
});

test('relations and the root query fields an extension adds answer null or an empty list', async () => {
  const mock = demoMock();
  const data = await clientOf(mock).request<{ node: { image: { id: number } | null; children: { nodes: unknown[] } } }>('{ node(id: 61) { ... on article { image { id } } children { nodes { id } } } }');
  assert.equal(data.node.image?.id, 55);
  assert.deepEqual(data.node.children.nodes, []);
});

test('tags: tag and tags of eztags, and Location answers its fields', async () => {
  const { createMockServer, mockSite } = await import('../src/index.js');
  const mock = createMockServer({ site: mockSite().tag('Topics', { id: 1 }).tag('Pasta', { id: 2, parentId: 1 }).folder({ name: 'Food' }) });
  const client = clientOf(mock);
  const data = await client.request<{ tag: Record<string, unknown>; tags: { keyword: string }[]; node: { location: Record<string, unknown> } }>(
    '{ tag(path: "Topics/Pasta") { id keyword parentId depth pathString isSynonym parent { keyword } path { keyword } url } tags { keyword } node(id: 60) { location { id depth url urlAlias content { name } parent { name } children { totalCount } } } }',
  );
  assert.deepEqual(data.tag, { id: 2, keyword: 'Pasta', parentId: 1, depth: 2, pathString: '/1/2/', isSynonym: false, parent: { keyword: 'Topics' }, path: [{ keyword: 'Topics' }], url: `${BASE}/tags/view/Topics/Pasta` });
  assert.deepEqual(data.tags, [{ keyword: 'Topics' }]);
  assert.deepEqual(data.node.location, { id: 60, depth: 2, url: `${BASE}/food`, urlAlias: 'food', content: { name: 'Food' }, parent: { name: 'Home' }, children: { totalCount: 0 } });
});
