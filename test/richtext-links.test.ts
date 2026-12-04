import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockServer, type MockServer } from '../src/index.js';
import { safeUrl, storeLinks, storedLinks, xmlFromHtml } from '../src/richtext.js';
import { BASE, WRITE_KEY, clientOf, demoSite } from './helpers.js';

interface Link {
  urlId: number | null;
  url: string | null;
  nodeId: number | null;
  objectId: number | null;
  nodeRemoteId: string | null;
  objectRemoteId: string | null;
  href: string | null;
  anchor: string | null;
}

const SECTION = '<?xml version="1.0" encoding="utf-8"?><section xmlns:image="http://ez.no/namespaces/ezpublish3/image/" xmlns:xhtml="http://ez.no/namespaces/ezpublish3/xhtml/" xmlns:custom="http://ez.no/namespaces/ezpublish3/custom/">';

/**
 * The demo site and two articles below the root: "Links" (node 67, a body of HTML with every kind of link) and
 * "Legacy" (node 68, stored XML in the old fixture form <link url="...">, a script address among them).
 */
function linksMock(): MockServer {
  const site = demoSite()
    .article({
      title: 'Links',
      remoteId: 'links',
      body: '<p><a href="https://example.org/">ext</a> <a href="eznode://64">about</a> <a href="eznode://66#x">staff</a> <a href="ezobject://54">about object</a> <a href="javascript:alert(1)">bad</a> <a href="#top">top</a> <a href="/contact">contact</a></p>',
    })
    .article({
      title: 'Legacy',
      intro: `${SECTION}<paragraph><link url="https://example.org/">same</link> <link url="javascript:alert(1)">script</link> <link node_id="999">gone</link> <link node_id="64" view="line">line</link></paragraph></section>`,
    });
  return createMockServer({
    site,
    siteaccesses: [{ name: 'site', languages: ['eng-GB'], rootNodeId: 2 }],
    keys: [{ key: WRITE_KEY, scopes: ['graphql:read', 'graphql:write'] }],
  });
}

const QUERY = 'query ($id: Int) { node(id: $id) { ... on article { intro { xml links { urlId url nodeId objectId nodeRemoteId objectRemoteId href anchor } } body { xml html links { urlId url nodeId objectId nodeRemoteId objectRemoteId href anchor } } } } }';

interface Answer {
  node: { intro: { xml: string; links: Link[] } | null; body: { xml: string; html: string; links: Link[] } | null };
}

test('links are stored as the kernel stores them: url_id in the URL table, node_id and object_id for content', () => {
  const mock = linksMock();
  const urls = mock.store.data.urls ?? [];
  const example = urls.find((u) => u.url === 'https://example.org/');
  assert.ok(example, 'the address of a fixture link is in the URL table');
  assert.equal(urls.filter((u) => u.url === 'https://example.org/').length, 1, 'one entry per address');
  const stored = (objectId: number, field: string): string => {
    const object = mock.store.object(objectId);
    assert.ok(object);
    return (mock.store.translation(object, 'eng-GB')?.fields[field] as { xml: string }).xml;
  };
  const body = stored(57, 'body');
  assert.match(body, new RegExp(`<link url_id="${example.id}">ext</link>`));
  assert.match(body, /<link node_id="64">about<\/link>/);
  assert.match(body, /<link node_id="66" anchor_name="x">staff<\/link>/);
  assert.match(body, /<link object_id="54">about object<\/link>/);
  assert.match(body, /<link anchor_name="top">top<\/link>/);
  assert.doesNotMatch(body, /javascript|url="/, 'a script address is refused, as the kernel refuses it; no url= is stored');
  const legacy = stored(58, 'intro');
  assert.match(legacy, new RegExp(`<link url_id="${example.id}">same</link>`), 'the old url= form is converted on load');
  assert.doesNotMatch(legacy, /\surl="/);
});

test('RichText.links answers every link with the address the site links to, as the kernel does', async () => {
  const mock = linksMock();
  const example = mock.store.urlId('https://example.org/');
  const contact = mock.store.urlId('/contact');
  const admin = await clientOf(mock, { key: WRITE_KEY }).request<Answer>(QUERY, { id: 67 });
  const about = { nodeId: 64, objectId: 54, nodeRemoteId: 'mock-node-64', objectRemoteId: mock.store.object(54)?.remoteId ?? '' };
  assert.deepEqual(admin.node.body?.links, [
    { urlId: example, url: 'https://example.org/', nodeId: null, objectId: null, nodeRemoteId: null, objectRemoteId: null, href: 'https://example.org/', anchor: null },
    { urlId: null, url: null, ...about, href: `${BASE}/about`, anchor: null },
    { urlId: null, url: null, nodeId: 66, objectId: 56, nodeRemoteId: 'mock-node-66', objectRemoteId: mock.store.object(56)?.remoteId ?? '', href: `${BASE}/staff-only#x`, anchor: 'x' },
    { urlId: null, url: null, ...about, href: `${BASE}/about`, anchor: null },
    { urlId: null, url: null, nodeId: null, objectId: null, nodeRemoteId: null, objectRemoteId: null, href: '#top', anchor: 'top' },
    { urlId: contact, url: '/contact', nodeId: null, objectId: null, nodeRemoteId: null, objectRemoteId: null, href: `${BASE}/contact`, anchor: null },
  ]);
  assert.equal(
    admin.node.body?.html,
    `<p><a href="https://example.org/">ext</a><a href="${BASE}/about">about</a><a href="${BASE}/staff-only#x">staff</a><a href="${BASE}/about">about object</a> bad <a href="#top">top</a><a href="${BASE}/contact">contact</a></p>`,
    'the HTML links where the links point (the mock drops the spaces between tags)',
  );
});

test('the anonymous user gets no address and nothing more of what it may not read', async () => {
  const mock = linksMock();
  const anonymous = await clientOf(mock).request<Answer>(QUERY, { id: 67 });
  assert.deepEqual(anonymous.node.body?.links[2], { urlId: null, url: null, nodeId: 66, objectId: null, nodeRemoteId: null, objectRemoteId: null, href: null, anchor: 'x' });
  assert.equal(anonymous.node.body?.links[1]?.href, `${BASE}/about`);
});

test('a script address of the URL table, a missing node and a view: as the kernel answers them', async () => {
  const mock = linksMock();
  const answer = await clientOf(mock, { key: WRITE_KEY }).request<Answer>(QUERY, { id: 68 });
  const links = answer.node.intro?.links ?? [];
  assert.equal(links.length, 4);
  assert.equal(links[0]?.href, 'https://example.org/');
  assert.deepEqual([links[1]?.urlId, links[1]?.url, links[1]?.href], [mock.store.urlId('javascript:alert(1)'), null, null], 'never a script address');
  assert.deepEqual([links[2]?.nodeId, links[2]?.href], [999, null]);
  assert.equal(links[3]?.href, `${BASE}/content/view/line/64`);
});

test('the answer names the purge tags of the linked locations, and of ids that did not resolve; html names none', async () => {
  const mock = linksMock();
  const client = clientOf(mock, { key: WRITE_KEY });
  const result = await client.execute('{ node(id: 67) { ... on article { body { links { href } } } } }');
  for (const tag of ['l64', 'l66', 'p64', 'pl2']) assert.ok(result.cacheTags.includes(tag), tag);
  const missing = await client.execute('{ node(id: 68) { ... on article { intro { links { href } } } } }');
  assert.ok(missing.cacheTags.includes('l999'), 'a missing node: its later publish purges the answer');
  const html = await client.execute('{ node(id: 67) { ... on article { body { html } } } }');
  assert.ok(!html.cacheTags.includes('l64'), 'like the kernel, html names no tags of linked locations');
  const anonymous = await clientOf(mock).execute('{ node(id: 67) { ... on article { body { links { href } } } } }');
  assert.ok(anonymous.cacheTags.includes('l66'), 'a node the user may not read is tagged too');
});

test('a fixture with a code point beyond U+10FFFF and a protocol-relative address loads and links nothing unsafe', async () => {
  const mock = createMockServer({
    site: demoSite().article({ title: 'Odd', body: `${SECTION}<paragraph><link url="//evil.example/">far</link> <link url="/a&#99999999;b">odd</link></paragraph></section>` }),
    siteaccesses: [{ name: 'site', languages: ['eng-GB'], rootNodeId: 2 }],
  });
  const answer = await clientOf(mock).request<Answer>(QUERY, { id: 67 });
  assert.deepEqual(answer.node.body?.links.map((l) => [l.url, l.href]), [[null, null], ['/a&#99999999;b', `${BASE}/a&#99999999;b`]]);
});

test('a mutation with format HTML or RAW stores links as the kernel does', async () => {
  const mock = linksMock();
  const client = clientOf(mock, { key: WRITE_KEY });
  const created = await client.request<{ createContent: { nodeId: number } }>(
    'mutation ($fields: [FieldInput!]!) { createContent(parentId: 60, classIdentifier: "article", fields: $fields) { nodeId } }',
    { fields: [
      { identifier: 'title', value: 'Linked' },
      { identifier: 'intro', value: `${SECTION}<paragraph><link url="https://raw.example/">raw</link></paragraph></section>` },
      { identifier: 'body', value: '<p><a href="https://new.example/">new</a> <a href="eznode://61">hello</a></p>', format: 'HTML' },
    ] },
  );
  const read = await client.request<Answer>(QUERY, { id: created.createContent.nodeId });
  assert.match(read.node.body?.xml ?? '', new RegExp(`<link url_id="${mock.store.urlId('https://new.example/')}">new</link>`));
  assert.deepEqual(read.node.body?.links.map((l) => l.href), ['https://new.example/', `${BASE}/news/hello-world`]);
  assert.equal(read.node.intro?.links[0]?.url, 'https://raw.example/');
});

test('the helpers: safe addresses, stored links and the conversion of url=', () => {
  for (const url of ['https://a.example/', 'mailto:a@example.com', 'tel:+4930', '/path', 'path/x', '#top', '?q=1', '&#99999999;x', '&#x7FFFFFFF;x'])
    assert.equal(safeUrl(url), url, url);
  for (const url of ['javascript:alert(1)', ' JavaScript:x', 'java\tscript:x', 'java&#x09;script:x', 'javascript&colon;x', '&#106avascript:x', 'java&#9script:x', '//evil.example/', '\\\\evil.example', '\\/evil.example', 'data:text/html,x', 'ftp://x', '', null])
    assert.equal(safeUrl(url), null, String(url));
  const ids = new Map<string, number>();
  const urlId = (url: string): number => ids.get(url) ?? (ids.set(url, ids.size + 1), ids.size);
  const xml = storeLinks(xmlFromHtml('<p><a href="https://a.example/">a</a><a href="https://a.example/">b</a><a href="ezobject://5#p">c</a></p>'), urlId);
  assert.deepEqual(storedLinks(xml).map((l) => [l.urlId, l.objectId, l.anchor]), [[1, null, null], [1, null, null], [null, 5, 'p']]);
  assert.equal(storeLinks('<link url_id="4" url="x">a</link>', urlId), '<link url_id="4" url="x">a</link>', 'a stored url_id is kept');
});
