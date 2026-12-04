import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExponentialGraphQLError } from '@exponentialcms/client';
import { READ_KEY, WRITE_KEY, clientOf, codes, demoMock, post } from './helpers.js';

const PAYLOAD = 'status contentId nodeId version content { id name url }';

interface Payload {
  status: string;
  contentId: number | null;
  nodeId: number | null;
  version: number | null;
  content: { id: number; name: string; url: string | null } | null;
}

async function graphqlCodes(promise: Promise<unknown>): Promise<string[]> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ExponentialGraphQLError) return error.codes;
    throw error;
  }
  return [];
}

test('createContent publishes below a location; the new content can be read at once', async () => {
  const mock = demoMock();
  const client = clientOf(mock, { key: WRITE_KEY });
  const data = await client.request<{ createContent: Payload }>(
    `mutation ($fields: [FieldInput!]!) { createContent(parentId: 60, classIdentifier: "article", fields: $fields) { ${PAYLOAD} } }`,
    { fields: [{ identifier: 'title', value: 'Fresh news' }, { identifier: 'intro', value: 'One.\n\nTwo.', format: 'TEXT' }, { identifier: 'body', value: '<h2>Head</h2><p>Text <em>here</em><script>x</script></p>', format: 'HTML' }] },
  );
  assert.equal(data.createContent.status, 'PUBLISHED');
  assert.equal(data.createContent.version, 1);
  assert.deepEqual(data.createContent.content, { id: data.createContent.contentId, name: 'Fresh news', url: 'https://www.example.com/news/fresh-news' });
  const read = await clientOf(mock).request<{ node: { name: string; intro: { text: string }; body: { html: string } } }>(
    'query ($id: Int) { node(id: $id) { name ... on article { intro { text } body { html } } } }',
    { id: data.createContent.nodeId },
  );
  assert.deepEqual(read.node, { name: 'Fresh news', intro: { text: 'One.\nTwo.' }, body: { html: '<h2>Head</h2><p>Text <em>here</em>x</p>' } });
  // mutations answer no cache tags
  assert.deepEqual(mock.findRequests({ query: 'createContent' })[0]?.cacheTags, []);
});

test('createContent refuses wrong input with BAD_USER_INPUT and a missing parent with NOT_FOUND', async () => {
  const mock = demoMock();
  const client = clientOf(mock, { key: WRITE_KEY });
  const create = (args: string): Promise<unknown> => client.request(`mutation { createContent(${args}) { status } }`);
  assert.deepEqual(await graphqlCodes(create('parentId: 60, classIdentifier: "article", fields: []')), ['BAD_USER_INPUT']);
  assert.deepEqual(await graphqlCodes(create('parentId: 60, classIdentifier: "nosuch", fields: [{ identifier: "title", value: "x" }]')), ['BAD_USER_INPUT']);
  assert.deepEqual(await graphqlCodes(create('parentId: 60, classIdentifier: "article", fields: [{ identifier: "nofield", value: "x" }]')), ['BAD_USER_INPUT']);
  assert.deepEqual(await graphqlCodes(create('parentId: 60, classIdentifier: "article", fields: [{ identifier: "title", value: "x" }, { identifier: "intro", value: "plain" }]')), ['BAD_USER_INPUT']);
  assert.deepEqual(await graphqlCodes(create('parentId: 999, classIdentifier: "article", fields: [{ identifier: "title", value: "x" }]')), ['NOT_FOUND']);
  // a section the user may not read is NOT_FOUND for the anonymous user, not FORBIDDEN
  const anon = demoMock({ anonymousMutations: true });
  const codesOf = await graphqlCodes(clientOf(anon).request('mutation { createContent(parentId: 66, classIdentifier: "folder", fields: [{ identifier: "name", value: "x" }]) { status } }'));
  assert.deepEqual(codesOf, ['NOT_FOUND']);
});

test('who may send a mutation: anonymous, a read key, a public key and GET are FORBIDDEN; mutations off are DISABLED', async () => {
  const mutation = 'mutation { hideContent(nodeId: 61) { status } }';
  const mock = demoMock();
  assert.deepEqual(await graphqlCodes(clientOf(mock).request(mutation)), ['FORBIDDEN']);
  assert.deepEqual(await graphqlCodes(clientOf(mock, { key: READ_KEY }).request(mutation)), ['FORBIDDEN']);
  assert.deepEqual(await graphqlCodes(clientOf(mock, { key: 'expk_public' }).request(mutation)), ['FORBIDDEN']);
  const get = await mock.fetch(`https://www.example.com/api/graphql?query=${encodeURIComponent(mutation)}`, { headers: { Authorization: `Bearer ${WRITE_KEY}` } });
  assert.deepEqual(codes((await get.json()) as Record<string, unknown>), ['FORBIDDEN']);
  const off = demoMock({ mutations: false });
  assert.deepEqual(await graphqlCodes(clientOf(off, { key: WRITE_KEY }).request(mutation)), ['DISABLED']);
  // nothing changed
  assert.equal(mock.store.node(61)?.hidden, false);
  assert.deepEqual(mock.events(), []);
});

test('a user who may read but not write gets FORBIDDEN', async () => {
  const mock = demoMock({
    site: (await import('./helpers.js')).demoSite().build(),
  });
  mock.store.data.users.push({ id: 20, login: 'reader', name: 'Reader', canWrite: false });
  mock.addKey({ key: 'expk_reader', scopes: ['graphql:read', 'graphql:write'], userId: 20 });
  assert.deepEqual(await graphqlCodes(clientOf(mock, { key: 'expk_reader' }).request('mutation { hideContent(nodeId: 61) { status } }')), ['FORBIDDEN']);
});

test('a draft: updateContent without publishing, read by version and by a preview token, then publishDraft', async () => {
  const mock = demoMock();
  const writer = clientOf(mock, { key: WRITE_KEY });
  const draft = await writer.request<{ updateContent: Payload }>(`mutation { updateContent(id: 51, fields: [{ identifier: "title", value: "Hello again" }], publish: false) { ${PAYLOAD} } }`);
  assert.equal(draft.updateContent.status, 'DRAFT');
  assert.equal(draft.updateContent.version, 2);
  assert.equal(draft.updateContent.content?.name, 'Hello again');
  // the published version is unchanged
  const anonymous = clientOf(mock);
  assert.equal((await anonymous.request<{ node: { name: string } }>('{ node(id: 61) { name } }')).node.name, 'Hello world');
  // the version: for the editor, not for the anonymous user
  assert.equal((await writer.request<{ content: { name: string } }>('{ content(id: 51, version: 2) { name } }')).content.name, 'Hello again');
  assert.equal((await anonymous.request<{ content: null }>('{ content(id: 51, version: 2) { name } }')).content, null);

  const token = await writer.request<{ createPreviewToken: { token: string; expires: string; contentId: number; version: number; language: string } }>('mutation { createPreviewToken(id: 51, ttl: 600) { token expires contentId version language } }');
  assert.equal(token.createPreviewToken.version, 2);
  assert.equal(token.createPreviewToken.language, 'eng-GB');
  assert.match(token.createPreviewToken.token, /^exp1\./);
  const preview = await anonymous.request<{ preview: { name: string; title: string } }>('query ($t: String!) { preview(token: $t) { name ... on article { title } } }', { t: token.createPreviewToken.token });
  assert.deepEqual(preview.preview, { name: 'Hello again', title: 'Hello again' });
  const changed = `${token.createPreviewToken.token.slice(0, -1)}0`;
  assert.deepEqual(await graphqlCodes(anonymous.request('query ($t: String!) { preview(token: $t) { name } }', { t: changed === token.createPreviewToken.token ? `${changed}1` : changed })), ['FORBIDDEN']);

  const published = await writer.request<{ publishDraft: Payload }>(`mutation { publishDraft(id: 51, version: 2) { ${PAYLOAD} } }`);
  assert.equal(published.publishDraft.status, 'PUBLISHED');
  assert.equal(published.publishDraft.content?.url, 'https://www.example.com/news/hello-again');
  assert.equal((await anonymous.request<{ node: { name: string } }>('{ node(id: 61) { name } }')).node.name, 'Hello again');
  assert.deepEqual(await graphqlCodes(writer.request('mutation { publishDraft(id: 51, version: 2) { status } }')), ['BAD_USER_INPUT']);
  mock.assertEvents([{ event: 'mutation', mutation: 'updateContent' }, { event: 'mutation', mutation: 'createPreviewToken' }, { event: 'update', objectId: 51 }, { event: 'mutation', mutation: 'publishDraft' }]);
});

test('preview tokens expire', async () => {
  let now = Date.parse('2026-03-01T10:00:00Z');
  const mock = demoMock({ now: () => new Date(now) });
  const writer = clientOf(mock, { key: WRITE_KEY });
  const { createPreviewToken } = await writer.request<{ createPreviewToken: { token: string; expires: string } }>('mutation { createPreviewToken(id: 51, ttl: 60) { token expires } }');
  assert.equal(createPreviewToken.expires, '2026-03-01T10:01:00+00:00');
  const read = (): Promise<unknown> => clientOf(mock).request('query ($t: String!) { preview(token: $t) { id } }', { t: createPreviewToken.token });
  assert.deepEqual(await read(), { preview: { id: 51 } });
  now += 61_000;
  assert.deepEqual(await graphqlCodes(read()), ['FORBIDDEN']);
});

test('new content as a draft has no location until publishDraft', async () => {
  const mock = demoMock();
  const writer = clientOf(mock, { key: WRITE_KEY });
  const { createContent } = await writer.request<{ createContent: Payload }>(`mutation { createContent(parentId: 2, classIdentifier: "folder", fields: [{ identifier: "name", value: "Later" }], publish: false) { ${PAYLOAD} } }`);
  assert.equal(createContent.status, 'DRAFT');
  assert.equal(createContent.nodeId, null);
  assert.deepEqual(createContent.content, { id: createContent.contentId, name: 'Later', url: null });
  assert.equal((await writer.request<{ content: null }>(`{ content(id: ${createContent.contentId}) { id } }`)).content, null);
  const { publishDraft } = await writer.request<{ publishDraft: Payload }>(`mutation { publishDraft(id: ${createContent.contentId}, version: 1) { ${PAYLOAD} } }`);
  assert.equal(publishDraft.status, 'PUBLISHED');
  assert.equal(publishDraft.content?.url, 'https://www.example.com/later');
  mock.assertEvents([{ event: 'publish', objectId: createContent.contentId }]);
});

test('translateContent adds a translation copied from the main language', async () => {
  const mock = demoMock();
  const writer = clientOf(mock, { key: WRITE_KEY });
  const { translateContent } = await writer.request<{ translateContent: Payload }>('mutation { translateContent(id: 51, language: "ger-DE", fields: [{ identifier: "title", value: "Hallo Welt" }]) { status version } }');
  assert.equal(translateContent.status, 'PUBLISHED');
  const german = await clientOf(mock, { siteaccess: 'ger' }).request<{ node: { name: string; languages: string[]; intro: { text: string } } }>('{ node(id: 61) { name languages ... on article { intro { text } } } }');
  assert.deepEqual(german.node, { name: 'Hallo Welt', languages: ['eng-GB', 'ger-DE'], intro: { text: 'The first story of the site.' } });
  assert.deepEqual(await graphqlCodes(writer.request('mutation { translateContent(id: 51, language: "xxx-XX") { status } }')), ['BAD_USER_INPUT']);
});

test('deleteContent to the trash and restoreContent back; for good with trash: false', async () => {
  const mock = demoMock();
  const writer = clientOf(mock, { key: WRITE_KEY });
  const { deleteContent } = await writer.request<{ deleteContent: Payload }>('mutation { deleteContent(nodeId: 60) { status contentId nodeId content { id } } }');
  assert.deepEqual(deleteContent, { status: 'TRASHED', contentId: 50, nodeId: 60, content: null });
  assert.equal((await writer.request<{ node: null }>('{ node(id: 61) { id } }')).node, null);
  assert.deepEqual(mock.events(['trash']).map((e) => e.objectId).sort(), [50, 51, 52, 53]);
  const { restoreContent } = await writer.request<{ restoreContent: Payload }>(`mutation { restoreContent(id: 50) { ${PAYLOAD} } }`);
  assert.equal(restoreContent.status, 'PUBLISHED');
  assert.equal(restoreContent.content?.url, 'https://www.example.com/news');
  assert.deepEqual(await graphqlCodes(writer.request('mutation { restoreContent(id: 50) { status } }')), ['BAD_USER_INPUT']);
  // the articles stay in the trash until restored themselves, below the restored folder
  assert.equal(mock.store.object(51)?.trash?.parentNodeId, 60);
  assert.deepEqual(await graphqlCodes(writer.request('mutation { restoreContent(id: 51) { status } }')), ['BAD_USER_INPUT']);
  const restored = await writer.request<{ restoreContent: Payload }>(`mutation { restoreContent(id: 51, parentId: ${restoreContent.nodeId ?? 0}) { ${PAYLOAD} } }`);
  assert.equal(restored.restoreContent.content?.url, 'https://www.example.com/news/hello-world');

  const gone = await writer.request<{ deleteContent: Payload }>('mutation { deleteContent(id: 54, trash: false) { status } }');
  assert.equal(gone.deleteContent.status, 'DELETED');
  assert.equal(mock.store.object(54), undefined);
  assert.deepEqual(await graphqlCodes(writer.request('mutation { deleteContent(nodeId: 2) { status } }')), ['FORBIDDEN']);
  assert.deepEqual(await graphqlCodes(writer.request('mutation { deleteContent { status } }')), ['BAD_USER_INPUT']);
  assert.deepEqual(await graphqlCodes(writer.request('mutation { deleteContent(id: 999) { status } }')), ['NOT_FOUND']);
});

test('moveContent, hideContent, revealContent and addLocation', async () => {
  const mock = demoMock();
  const writer = clientOf(mock, { key: WRITE_KEY });
  const moved = await writer.request<{ moveContent: Payload }>(`mutation { moveContent(nodeId: 61, newParentId: 64) { ${PAYLOAD} } }`);
  assert.equal(moved.moveContent.status, 'DONE');
  assert.equal(moved.moveContent.content?.url, 'https://www.example.com/about/hello-world');
  mock.assertEvents([{ event: 'move', objectId: 51, oldParentNodeId: 60, newParentNodeId: 64 }]);
  assert.deepEqual(await graphqlCodes(writer.request('mutation { moveContent(nodeId: 60, newParentId: 62) { status } }')), ['BAD_USER_INPUT']);

  const hidden = await writer.request<{ hideContent: Payload }>('mutation { hideContent(nodeId: 64) { status content { id } } }');
  assert.deepEqual(hidden.hideContent, { status: 'DONE', content: null });
  assert.equal((await clientOf(mock).request<{ node: null }>('{ node(id: 61) { id } }')).node, null);
  await writer.request('mutation { revealContent(nodeId: 64) { status } }');
  assert.equal((await clientOf(mock).request<{ node: { id: number } }>('{ node(id: 61) { id } }')).node.id, 51);

  const added = await writer.request<{ addLocation: Payload }>('mutation { addLocation(id: 55, parentId: 60) { status nodeId } }');
  assert.equal(added.addLocation.status, 'DONE');
  const locations = await writer.request<{ content: { locations: { id: number }[]; mainLocation: { id: number } } }>('{ content(id: 55) { locations { id } mainLocation { id } } }');
  assert.deepEqual(locations.content.locations.map((l) => l.id), [65, added.addLocation.nodeId]);
  assert.equal(locations.content.mainLocation.id, 65);
});

test('assignSection and setObjectStates', async () => {
  const mock = demoMock();
  const writer = clientOf(mock, { key: WRITE_KEY });
  const done = await writer.request<{ assignSection: Payload }>('mutation { assignSection(nodeId: 60, sectionId: 6) { status } }');
  assert.equal(done.assignSection.status, 'DONE');
  assert.equal(mock.store.object(51)?.sectionId, 6);
  assert.equal((await clientOf(mock).request<{ node: null }>('{ node(id: 61) { id } }')).node, null);
  await writer.request('mutation { assignSection(nodeId: 60, sectionId: 1, scope: "object") { status } }');
  assert.equal(mock.store.object(50)?.sectionId, 1);
  assert.equal(mock.store.object(51)?.sectionId, 6);
  assert.deepEqual(await graphqlCodes(writer.request('mutation { assignSection(nodeId: 60, sectionId: 99) { status } }')), ['BAD_USER_INPUT']);

  const states = await writer.request<{ setObjectStates: Payload }>('mutation { setObjectStates(id: 51, states: ["review/approved"]) { status } }');
  assert.equal(states.setObjectStates.status, 'DONE');
  assert.equal(mock.store.object(51)?.states['review'], 'approved');
  assert.deepEqual(await graphqlCodes(writer.request('mutation { setObjectStates(id: 51, states: ["review/nosuch"]) { status } }')), ['BAD_USER_INPUT']);
  assert.deepEqual(await graphqlCodes(writer.request('mutation { setObjectStates(id: 51, states: ["ez_lock/locked"]) { status } }')), ['BAD_USER_INPUT']);
});

test('a workflow holds a publish (PENDING) or cancels it (CANCELLED)', async () => {
  let decision: 'PENDING' | 'CANCELLED' | undefined = 'PENDING';
  const mock = demoMock({ workflow: () => decision });
  const writer = clientOf(mock, { key: WRITE_KEY });
  const held = await writer.request<{ updateContent: Payload }>('mutation { updateContent(id: 51, fields: [{ identifier: "title", value: "Held" }]) { status content { id } } }');
  assert.deepEqual(held.updateContent, { status: 'PENDING', content: null });
  assert.equal(mock.store.object(51)?.currentVersion, 1);
  decision = 'CANCELLED';
  const cancelled = await writer.request<{ createContent: Payload }>('mutation { createContent(parentId: 2, classIdentifier: "folder", fields: [{ identifier: "name", value: "No" }]) { status contentId } }');
  assert.deepEqual(cancelled.createContent, { status: 'CANCELLED', contentId: null });
});

test('several mutations in one request run one after the other; a failing one answers null and an error', async () => {
  const mock = demoMock();
  const { json } = await post(
    mock,
    { query: 'mutation { a: hideContent(nodeId: 64) { status } b: hideContent(nodeId: 999) { status } c: revealContent(nodeId: 64) { status } }' },
    { Authorization: `Bearer ${WRITE_KEY}` },
  );
  assert.deepEqual(json['data'], { a: { status: 'DONE' }, b: null, c: { status: 'DONE' } });
  assert.deepEqual(codes(json), ['NOT_FOUND']);
});

test('uploadImage takes a file of a multipart request', async () => {
  const mock = demoMock();
  const writer = clientOf(mock, { key: WRITE_KEY });
  const file = new File([new Uint8Array(2048)], 'Sea View.png', { type: 'image/png' });
  const data = await writer.request<{ uploadImage: { status: string; content: { name: string; image: { url: string; mimeType: string; alt: string } } } }>(
    'mutation ($f: Upload!) { uploadImage(parentId: 2, file: $f, alt: "The sea") { status content { name ... on image { image { url mimeType alt } } } } }',
    { f: file },
  );
  assert.equal(data.uploadImage.status, 'PUBLISHED');
  assert.equal(data.uploadImage.content.name, 'Sea_View');
  assert.equal(data.uploadImage.content.image.mimeType, 'image/png');
  assert.equal(data.uploadImage.content.image.alt, 'The sea');
  assert.match(data.uploadImage.content.image.url, /Sea_View\.png$/);
  assert.match(mock.lastRequest?.body ?? '', /"operations"|uploadImage/);
  // a string is not a file
  assert.deepEqual(await graphqlCodes(writer.request('mutation ($f: Upload!) { uploadImage(parentId: 2, file: $f) { status } }', { f: 'x' })), ['VALIDATION']);
  // uploadFromUrl is off until hosts are listed
  assert.deepEqual(await graphqlCodes(writer.request('mutation { uploadFromUrl(parentId: 2, url: "https://cdn.example.com/a.jpg") { status } }')), ['BAD_USER_INPUT']);
  const hosts = demoMock({ uploadFromUrlHosts: ['cdn.example.com'] });
  const fromUrl = await clientOf(hosts, { key: WRITE_KEY }).request<{ uploadFromUrl: { status: string; content: { name: string } } }>('mutation { uploadFromUrl(parentId: 2, url: "https://cdn.example.com/photos/bay.jpg") { status content { name } } }');
  assert.deepEqual(fromUrl.uploadFromUrl, { status: 'PUBLISHED', content: { name: 'bay' } });
});

test('field formats of datatypes: integers, booleans, keywords, relations, selections', async () => {
  const mock = demoMock();
  const writer = clientOf(mock, { key: WRITE_KEY });
  const { createContent } = await writer.request<{ createContent: Payload }>(
    'mutation { createContent(parentId: 2, classIdentifier: "folder", fields: [{ identifier: "name", value: "Kw" }, { identifier: "tags", value: "a, b" }, { identifier: "show_children", value: "1" }, { identifier: "publish_date", value: "1767225600" }]) { contentId nodeId } }',
  );
  const read = await writer.request<{ node: { tags: string[]; show_children: boolean; publish_date: string } }>(`{ node(id: ${createContent.nodeId}) { ... on folder { tags show_children publish_date } } }`);
  assert.deepEqual(read.node, { tags: ['a', 'b'], show_children: true, publish_date: '2026-01-01T00:00:00+00:00' });
  const related = await writer.request<{ createContent: Payload }>('mutation { createContent(parentId: 60, classIdentifier: "article", fields: [{ identifier: "title", value: "Rel" }, { identifier: "image", value: "55" }]) { nodeId } }');
  const image = await writer.request<{ node: { image: { name: string } } }>(`{ node(id: ${related.createContent.nodeId}) { ... on article { image { name } } } }`);
  assert.equal(image.node.image.name, 'Harbour');
  assert.deepEqual(await graphqlCodes(writer.request('mutation { createContent(parentId: 60, classIdentifier: "article", fields: [{ identifier: "title", value: "Rel" }, { identifier: "image", value: "abc" }]) { nodeId } }')), ['BAD_USER_INPUT']);
});
