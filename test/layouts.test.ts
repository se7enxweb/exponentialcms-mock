import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockServer, exampleSite, mockSite } from '../src/index.js';
import { clientOf, codes, post } from './helpers.js';

const LAYOUT = `
  id identifier name type shared modified
  zones {
    identifier linkedLayoutId linkedZone
    blocks {
      id definition viewType itemViewType name position placeholder collectionType
      parameters { name value }
      title: parameter(name: "title")
      items { id name }
      children { id definition placeholder items { name } }
    }
  }`;

interface Block {
  id: number;
  definition: string;
  viewType: string | null;
  itemViewType: string | null;
  position: number;
  placeholder: string | null;
  collectionType: string | null;
  parameters: { name: string; value: string | null }[];
  title: string | null;
  items: { id: number; name: string }[];
  children: { id: number; definition: string; placeholder: string; items: { name: string }[] }[];
}
interface Layout {
  id: number;
  identifier: string;
  shared: boolean;
  zones: { identifier: string; linkedLayoutId: number | null; linkedZone: string | null; blocks: Block[] }[];
}

test('layout by id, identifier and URL alias; the front page by ""; a page below a subtree rule', async () => {
  const client = clientOf(createMockServer({ site: exampleSite() }));
  const data = await client.request<Record<string, { id: number; identifier: string } | null>>(`{
    byId: layout(id: 29) { id identifier }
    byIdentifier: layout(identifier: "home") { id }
    front: layout(urlAlias: "") { id }
    news: layout(urlAlias: "news") { identifier }
    story: layout(urlAlias: "news/hello-world") { identifier }
    about: layout(urlAlias: "about") { id }
    missing: layout(id: 999) { id }
  }`);
  assert.equal(data['byId']?.identifier, 'home');
  assert.equal(data['byIdentifier']?.id, 29);
  assert.equal(data['front']?.id, 29);
  assert.equal(data['news']?.identifier, 'section');
  assert.equal(data['story']?.identifier, 'section');
  assert.equal(data['about'], null);
  assert.equal(data['missing'], null);
});

test('layout needs exactly one of id, identifier and urlAlias', async () => {
  const mock = createMockServer({ site: exampleSite() });
  const answer = await post(mock, { query: '{ layout(id: 29, identifier: "home") { id } }' });
  assert.deepEqual(codes(answer.json), ['BAD_USER_INPUT']);
});

test('zones, blocks, parameters, manual items and children; a linked zone shows the shared zone\'s blocks', async () => {
  const client = clientOf(createMockServer({ site: exampleSite() }));
  const { layout } = await client.request<{ layout: Layout }>(`{ layout(id: 29) { ${LAYOUT} } }`);
  assert.equal(layout.shared, false);
  assert.deepEqual(layout.zones.map((z) => z.identifier), ['header', 'main', 'footer']);
  const header = layout.zones[0];
  assert.equal(header?.linkedLayoutId, 2);
  assert.equal(header?.linkedZone, 'header');
  assert.deepEqual(header?.blocks.map((b) => b.id), [1]);
  const main = layout.zones[1];
  assert.equal(main?.linkedLayoutId, null);
  const [title, list, columns] = main?.blocks ?? [];
  assert.equal(title?.title, 'Welcome to the harbour');
  assert.deepEqual(title?.parameters, [{ name: 'title', value: 'Welcome to the harbour' }, { name: 'use_link', value: '0' }]);
  assert.equal(title?.collectionType, null);
  assert.deepEqual(title?.items, []);
  assert.equal(list?.collectionType, 'manual');
  assert.equal(list?.viewType, 'grid');
  assert.equal(list?.position, 1);
  assert.deepEqual(list?.items.map((i) => i.name), ['Hello world', 'Second story']);
  assert.deepEqual(columns?.children.map((c) => [c.id, c.placeholder]), [[13, 'left'], [14, 'right']]);
  assert.deepEqual(columns?.children[1]?.items.map((i) => i.name), ['About']);
});

test('a dynamic collection has no items; Location.layout follows the rules', async () => {
  const client = clientOf(createMockServer({ site: exampleSite() }));
  const data = await client.request<{ node: { location: { layout: Layout | null } } }>(`{ node(urlAlias: "news") { location { layout { ${LAYOUT} } } } }`);
  const main = data.node.location.layout?.zones[1];
  assert.equal(main?.blocks[0]?.collectionType, 'dynamic');
  assert.deepEqual(main?.blocks[0]?.items, []);
});

test('an item the user may not read is left out; its content tags are named', async () => {
  const site = mockSite()
    .folder({ name: 'Open', nodeId: 70 })
    .folder({ name: 'Closed', nodeId: 71, sectionId: 6 })
    .layout({ id: 5, identifier: 'p', zones: [{ identifier: 'main', blocks: [{ id: 1, definition: 'list', collection: { type: 'manual', nodeIds: [70, 71, 999] } }] }] }, ['']);
  const client = clientOf(createMockServer({ site }));
  const result = await client.execute<{ layout: { zones: { blocks: { items: { name: string }[] }[] }[] } }>('{ layout(urlAlias: "") { zones { blocks { items { name } } } } }');
  assert.deepEqual(result.data.layout.zones[0]?.blocks[0]?.items.map((i) => i.name), ['Open']);
  assert.ok(result.cacheTags.includes('l70'));
});

test('links as the kernel follows them: both halves, any target layout, a cycle or a missing target stops at the last zone reached', async () => {
  const site = mockSite()
    .layout({ id: 1, identifier: 'not_shared', zones: [{ identifier: 'z', blocks: [{ id: 1, definition: 'text' }] }] })
    .layout({ id: 2, identifier: 'loop_a', shared: true, zones: [{ identifier: 'z', linkedLayoutId: 3, linkedZone: 'z', blocks: [{ id: 21, definition: 'text' }] }] })
    .layout({ id: 3, identifier: 'loop_b', shared: true, zones: [{ identifier: 'z', linkedLayoutId: 2, linkedZone: 'z', blocks: [{ id: 22, definition: 'text' }] }] })
    .layout({
      id: 4,
      identifier: 'page',
      zones: [
        { identifier: 'half', linkedLayoutId: 1, blocks: [{ id: 9, definition: 'title' }] },
        { identifier: 'otherHalf', linkedZone: 'z', blocks: [{ id: 10, definition: 'title' }] },
        { identifier: 'notShared', linkedLayoutId: 1, linkedZone: 'z' },
        { identifier: 'loop', linkedLayoutId: 2, linkedZone: 'z' },
        { identifier: 'missing', linkedLayoutId: 1, linkedZone: 'nope', blocks: [{ id: 11, definition: 'title' }] },
        { identifier: 'zero', linkedLayoutId: 0, linkedZone: '', blocks: [{ id: 12, definition: 'title' }] },
      ],
    });
  const client = clientOf(createMockServer({ site }));
  const { layout } = await client.request<{ layout: Layout }>('{ layout(id: 4) { id identifier shared zones { identifier linkedLayoutId linkedZone blocks { id } } } }');
  assert.deepEqual(
    layout.zones.map((z) => [z.identifier, z.linkedLayoutId, z.linkedZone, z.blocks.map((b) => b.id)]),
    [
      ['half', 1, null, [9]],
      ['otherHalf', null, 'z', [10]],
      ['notShared', 1, 'z', [1]],
      ['loop', 2, 'z', [22]],
      ['missing', 1, 'nope', [11]],
      ['zero', null, null, [12]],
    ],
  );
});

test('empty values as the server answers them: null for view types, name and placeholder; the layout name as stored', async () => {
  const site = mockSite().layout({
    id: 1,
    identifier: 'plain',
    zones: [{ identifier: 'main', blocks: [{ id: 1, definition: 'text', viewType: '', itemViewType: '', name: '', placeholder: '' }] }],
  });
  const client = clientOf(createMockServer({ site }));
  const data = await client.request<{ layout: { name: string | null; type: string | null; zones: { blocks: Record<string, unknown>[] }[] } }>(
    '{ layout(id: 1) { name type zones { blocks { viewType itemViewType name placeholder } } } }',
  );
  assert.equal(data.layout.name, '');
  assert.equal(data.layout.type, '');
  assert.deepEqual(data.layout.zones[0]?.blocks[0], { viewType: null, itemViewType: null, name: null, placeholder: null });
});

test('positions as stored order the blocks; an explicit null argument counts; a layout of the administration is not answered', async () => {
  const site = mockSite()
    .layout({ id: 1, identifier: 'p', zones: [{ identifier: 'main', blocks: [{ id: 1, definition: 'a', position: 5 }, { id: 2, definition: 'b', position: 2, children: [{ id: 3, definition: 'c', position: 9 }, { id: 4, definition: 'd', position: 1 }] }] }] })
    .layout({ id: 7, identifier: 'admin_dashboard', group: 'admin', zones: [] }, ['admin']);
  const mock = createMockServer({ site });
  const client = clientOf(mock);
  const data = await client.request<{ layout: { zones: { blocks: { id: number; position: number; children: { id: number; position: number }[] }[] }[] } }>(
    '{ layout(id: 1) { zones { blocks { id position children { id position } } } } }',
  );
  const blocks = data.layout.zones[0]?.blocks ?? [];
  assert.deepEqual(blocks.map((b) => [b.id, b.position]), [[2, 2], [1, 5]]);
  assert.deepEqual(blocks[0]?.children.map((c) => [c.id, c.position]), [[4, 1], [3, 9]]);
  assert.deepEqual(codes((await post(mock, { query: '{ layout(id: 1, identifier: null) { id } }' })).json), ['BAD_USER_INPUT']);
  const nullOnly = await client.request<{ layout: unknown }>('{ layout(id: null) { id } }');
  assert.equal(nullOnly.layout, null);
  const admin = await client.request<Record<string, unknown>>('{ byId: layout(id: 7) { id } byAlias: layout(urlAlias: "admin") { id } }');
  assert.deepEqual(admin, { byId: null, byAlias: null });
});

test('the builder refuses a layout id or identifier twice', () => {
  assert.throws(() => mockSite().layout({ id: 1, identifier: 'a', zones: [] }).layout({ id: 1, identifier: 'b', zones: [] }), /taken/);
});
