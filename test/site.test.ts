import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DEFAULT_SCHEMA, MockApiError, classesFromSchema, createMockServer, mockSite } from '../src/index.js';
import { buildSchema } from 'graphql';
import { WRITE_KEY, clientOf, codes, demoSite, post } from './helpers.js';

test('the embedded default schema is schema/default.graphql (run scripts/embed-schema.mjs after a change)', async () => {
  assert.equal(DEFAULT_SCHEMA, await readFile('schema/default.graphql', 'utf8'));
});

test('the classes of the default schema, read from its descriptions', () => {
  const classes = classesFromSchema(buildSchema(DEFAULT_SCHEMA));
  assert.deepEqual(classes.map((c) => [c.identifier, c.typeName, c.id, c.container]), [['folder', 'folder', 1, true], ['article', 'article', 2, true], ['image', 'image', 5, false], ['user', 'user', 4, false], ['feedback_form', 'feedback_form', 101, false]]);
  const folder = classes[0];
  assert.deepEqual(folder?.fields.map((f) => [f.identifier, f.fieldName, f.datatype, f.graphqlType]).slice(0, 3), [['name', 'name_field', 'ezstring', 'String'], ['short_name', 'short_name', 'ezstring', 'String'], ['short_description', 'short_description', 'ezxmltext', 'RichText']]);
  assert.equal(folder?.fields.find((f) => f.identifier === 'tags')?.mapped, true);
});

test('the builder: ids counting from 50 and 60, explicit ids, URL aliases unique among siblings, the trash', async () => {
  const site = mockSite({ rootName: 'Start' })
    .folder({ name: 'Same' })
    .folder({ name: 'Same' })
    .folder({ id: 500, nodeId: 600, name: 'Fixed', urlAlias: 'custom', remoteId: 'fixed' })
    .folder({ name: 'Gone', trashed: true })
    .content('user', { first_name: 'Ada', last_name: 'Example' })
    .tag('Topics');
  const data = site.build();
  assert.deepEqual(data.objects.map((o) => o.id), [1, 50, 51, 500, 52, 53]);
  assert.deepEqual(data.nodes.map((n) => n.id), [1, 2, 60, 61, 600, 63]);
  assert.throws(() => mockSite().folder({ id: 1, name: 'x' }), /taken/);
  const mock = createMockServer({ site, keys: [{ key: WRITE_KEY, scopes: ['graphql:read', 'graphql:write'] }] });
  const client = clientOf(mock);
  const answer = await client.request<{ children: { nodes: { name: string; urlAlias: string }[] }; root: { name: string } }>('{ root: node(urlAlias: "") { name } children(parentId: 2) { nodes { name urlAlias } } }');
  assert.equal(answer.root.name, 'Start');
  assert.deepEqual(answer.children.nodes.map((n) => [n.name, n.urlAlias]), [['Same', 'same'], ['Same', 'same2'], ['Ada Example', 'ada-example'], ['Fixed', 'custom']]);
  const restored = await clientOf(mock, { key: WRITE_KEY }).request<{ restoreContent: { status: string; content: { url: string } } }>('mutation { restoreContent(id: 52) { status content { url } } }');
  assert.deepEqual(restored.restoreContent, { status: 'PUBLISHED', content: { url: 'https://www.example.com/gone' } });
  // build() hands out a copy: changing it changes nothing in the builder
  data.objects.length = 0;
  assert.equal(site.build().objects.length, 6);
});

test('a site given as data, and changes to the store in a test', async () => {
  const mock = createMockServer({ site: demoSite().build() });
  const object = mock.store.object(51);
  assert.ok(object);
  object.sectionId = 6;
  assert.equal((await clientOf(mock).request<{ node: null }>('{ node(id: 61) { id } }')).node, null);
  mock.reset();
  assert.equal((await clientOf(mock).request<{ node: { id: number } }>('{ node(id: 61) { id } }')).node.id, 51);
});

test('resolvers of yours: root fields of extensions, overrides, and MockApiError codes; the rest answers null', async () => {
  const sdl = `${DEFAULT_SCHEMA}
type Status { pending: Int! }
extend type Query { migrationStatus: Status, migrations: [Status!]!, answer: Status!, broken: Int }
`;
  const mock = createMockServer({
    schema: sdl,
    resolvers: {
      Query: {
        migrationStatus: () => ({ pending: 2 }),
        broken: () => {
          throw new MockApiError('FORBIDDEN', 'Not for you.');
        },
      },
    },
  });
  const { json } = await post(mock, { query: '{ migrationStatus { pending } migrations { pending } broken }' });
  assert.deepEqual(json['data'], { migrationStatus: { pending: 2 }, migrations: [], broken: null });
  assert.deepEqual(codes(json), ['FORBIDDEN']);
  const missing = await post(mock, { query: '{ answer { pending } }' });
  assert.deepEqual(codes(missing.json), ['INTERNAL']);
  assert.throws(() => createMockServer({ resolvers: { Nope: {} } }), /no object type Nope/);
  assert.throws(() => createMockServer({ resolvers: { Query: { nope: () => 1 } } }), /has no field nope/);
});

test('an error of a resolver of yours that is not a MockApiError is INTERNAL, without its message', async () => {
  const mock = createMockServer({
    resolvers: {
      Query: {
        siteaccess: () => {
          throw new Error('secret detail');
        },
      },
    },
  });
  const { json } = await post(mock, { query: '{ siteaccess { name } }' });
  assert.deepEqual(json['errors'], [{ message: 'Internal server error', locations: [{ line: 1, column: 3 }], path: ['siteaccess'], extensions: { code: 'INTERNAL', requestId: (json['extensions'] as { requestId: string }).requestId } }]);
});

test('exampleSite: a small ready-made site for examples', async () => {
  const { exampleSite } = await import('../src/index.js');
  const mock = createMockServer({ site: exampleSite() });
  const data = await clientOf(mock).request<{ news: { children: { nodes: { name: string }[] } }; about: { name: string }; image: { name: string; image: { width: number } }; hello: { image: { name: string } } }>(`{
    news: node(urlAlias: "news") { children { nodes { name } } }
    about: node(urlAlias: "about", language: "ger-DE") { name }
    image: node(urlAlias: "media/harbour") { name ... on image { image { width } } }
    hello: content(remoteId: "hello-world") { ... on article { image { name } } }
  }`);
  assert.deepEqual(data.news.children.nodes.map((n) => n.name), ['Second story', 'Hello world']);
  assert.equal(data.about.name, 'Über uns');
  assert.deepEqual(data.image, { name: 'Harbour', image: { width: 1600 } });
  assert.equal(data.hello.image.name, 'Harbour');
});
