import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SCHEMA, createMockServer, generateContent } from '../src/index.js';
import { READ_KEY, clientOf } from './helpers.js';

/** The fields every content type has, taken from the default schema's user type. */
function contentFields(): string {
  const start = DEFAULT_SCHEMA.indexOf('type user implements Content {');
  const end = DEFAULT_SCHEMA.indexOf('"First name (ezstring)"', start);
  return DEFAULT_SCHEMA.slice(start + 'type user implements Content {'.length, end);
}

const DATATYPES: [string, string, string][] = [
  ['title', 'ezstring', 'String'],
  ['summary', 'eztext', 'String'],
  ['body', 'ezxmltext', 'RichText'],
  ['photo', 'ezimage', 'Image'],
  ['count', 'ezinteger', 'Int'],
  ['ratio', 'ezfloat', 'Float'],
  ['active', 'ezboolean', 'Boolean'],
  ['day', 'ezdate', 'String'],
  ['moment', 'ezdatetime', 'String'],
  ['clock', 'eztime', 'String'],
  ['website', 'ezurl', 'Link'],
  ['email', 'ezemail', 'String'],
  ['keywords', 'ezkeyword', '[String!]!'],
  ['colour', 'ezselection', '[SelectionOption!]!'],
  ['related', 'ezobjectrelation', 'Content'],
  ['relatedList', 'ezobjectrelationlist', '[Content!]!'],
  ['topics', 'eztags', '[Tag!]!'],
  ['price', 'ezprice', 'Price'],
  ['attachment', 'ezbinaryfile', 'BinaryFile'],
  ['authors', 'ezauthor', '[Author!]!'],
  ['place', 'ezgmaplocation', 'GeoLocation'],
  ['rating', 'ezsrrating', 'Rating'],
  ['table', 'ezmatrix', 'Matrix'],
  ['metadata', 'xrowmetadata', 'Metadata'],
  ['country', 'ezcountry', 'String'],
];

const SDL = `${DEFAULT_SCHEMA}
"Showcase (class showcase)"
type showcase implements Content {${contentFields()}${DATATYPES.map(([name, datatype, type]) => `  "${name} (${datatype})"\n  ${name}: ${type}\n`).join('\n')}}
`;

const SUMMARY = {
  schemaHash: 'b0b0b0b0b0b0',
  classes: [
    { identifier: 'folder', type: 'folder', name: 'Folder', container: true, fields: [{ attribute: 'name', field: 'name_field', datatype: 'ezstring', graphqlType: 'String', required: true }] },
    { identifier: 'image', type: 'image', name: 'Image', container: false, fields: [{ attribute: 'name', field: 'name_field', datatype: 'ezstring', graphqlType: 'String' }, { attribute: 'image', field: 'image', datatype: 'ezimage', graphqlType: 'Image' }] },
    {
      identifier: 'showcase',
      type: 'showcase',
      name: 'Showcase',
      container: false,
      fields: DATATYPES.map(([name, datatype, type]) => ({
        attribute: name,
        field: name,
        datatype,
        graphqlType: type,
        mapped: datatype !== 'ezcountry',
        options: datatype === 'ezselection' ? [{ id: 1, name: 'Red' }, { id: 2, name: 'Blue' }] : [],
      })),
    },
  ],
};

test('generateContent is deterministic: the same seed gives the same site, another seed another', () => {
  const a = generateContent(SUMMARY, { seed: 7, perClass: 3 });
  const b = generateContent(SUMMARY, { seed: 7, perClass: 3 });
  const c = generateContent(SUMMARY, { seed: 8, perClass: 3 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
  assert.equal(a.objects.length, 1 + 3 * 3);
  assert.ok(a.tags.length > 0);
  assert.deepEqual(generateContent(SUMMARY, { perClass: 1, classes: ['image'] }).objects.map((o) => o.classIdentifier), ['folder', 'image']);
});

test('generated content answers every datatype in its type', async () => {
  const mock = createMockServer({ schema: SDL, classes: SUMMARY, site: generateContent(SUMMARY, { seed: 3, perClass: 2, languages: ['eng-GB', 'ger-DE'] }), keys: [{ key: READ_KEY }] });
  assert.equal(mock.schemaHash, 'b0b0b0b0b0b0');
  const client = clientOf(mock, { key: READ_KEY });
  const data = await client.request<{ children: { totalCount: number; nodes: Record<string, unknown>[] } }>(`{
    children(parentId: 2, depth: 3, classes: ["showcase"], limit: 5) {
      totalCount
      nodes {
        name languages urlAlias parent { classIdentifier }
        ... on showcase {
          title summary body { text html xml } photo { url width height alt variations { alias width } }
          count ratio active day moment clock website { url text } email keywords colour { id name }
          related { id } relatedList { id } topics { id keyword } price { price incVat exVat vatPercent }
          attachment { fileName mimeType size url } authors { name } place { latitude longitude address }
          rating { average count } table { columns rows } metadata { title keywords } country
        }
      }
    }
  }`);
  assert.equal(data.children.totalCount, 2);
  for (const node of data.children.nodes) {
    assert.equal(typeof node['title'], 'string');
    assert.equal(node['name'], node['title']);
    assert.equal((node['parent'] as { classIdentifier: string }).classIdentifier, 'folder');
    assert.match(String((node['body'] as { xml: string }).xml), /^<\?xml/);
    assert.match(String((node['body'] as { html: string }).html), /^<p>/);
    const photo = node['photo'] as { url: string; width: number; height: number; variations: { alias: string; width: number }[] };
    assert.match(photo.url, /^https:\/\/www\.example\.com\/var\/site\/storage\/images\/.+\.jpg$/);
    assert.equal(photo.width * 3, photo.height * 4);
    assert.deepEqual(photo.variations.map((v) => v.alias), ['small', 'medium', 'large']);
    assert.equal(typeof node['count'], 'number');
    assert.equal(typeof node['ratio'], 'number');
    assert.equal(typeof node['active'], 'boolean');
    assert.match(String(node['day']), /^\d{4}-\d{2}-\d{2}$/);
    assert.match(String(node['moment']), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/);
    assert.match(String(node['clock']), /^\d{2}:\d{2}:\d{2}$/);
    assert.match(String((node['website'] as { url: string }).url), /^https:\/\//);
    assert.match(String(node['email']), /@example\.com$/);
    assert.ok(Array.isArray(node['keywords']) && (node['keywords'] as unknown[]).length > 0);
    assert.ok(['Red', 'Blue'].includes((node['colour'] as { name: string }[])[0]?.name ?? ''));
    assert.equal(typeof (node['related'] as { id: number } | null)?.id, 'number');
    assert.ok((node['relatedList'] as unknown[]).length > 0);
    assert.ok((node['topics'] as { keyword: string }[]).every((t) => typeof t.keyword === 'string'));
    const price = node['price'] as { price: number; incVat: number; exVat: number; vatPercent: number };
    assert.equal(price.vatPercent, 25);
    assert.equal(price.incVat, price.price);
    assert.match(String((node['attachment'] as { url: string }).url), /\/content\/download\/\d+\/\d+\/version\/1\/file\/.+\.pdf$/);
    assert.equal((node['authors'] as { name: string }[]).length, 1);
    assert.equal(typeof (node['place'] as { latitude: number }).latitude, 'number');
    assert.equal(typeof (node['rating'] as { count: number }).count, 'number');
    assert.deepEqual((node['table'] as { columns: string[] }).columns, ['Name', 'Value']);
    assert.equal(typeof (node['metadata'] as { title: string }).title, 'string');
    assert.match(String(node['country']), /"code"/);
  }
  // every second object has a translation
  assert.ok(data.children.nodes.some((n) => (n['languages'] as string[]).includes('ger-DE')));
  const german = await clientOf(mock, { key: READ_KEY }).request<{ children: { nodes: { name: string; language: string }[] } }>('{ children(parentId: 2, depth: 3, classes: ["showcase"], language: "ger-DE") { nodes { name language } } }');
  assert.ok(german.children.nodes.some((n) => n.language === 'ger-DE' && n.name.endsWith('(ger-DE)')));
});

test('a class summary maps attribute identifiers to field names (name -> name_field) for mutations', async () => {
  const mock = createMockServer({ schema: SDL, classes: SUMMARY, site: generateContent(SUMMARY, { perClass: 1 }), keys: [{ key: 'expk_w', scopes: ['graphql:read', 'graphql:write'] }] });
  const client = clientOf(mock, { key: 'expk_w' });
  const made = await client.request<{ createContent: { content: { name: string; colour: { name: string }[]; count: number; keywords: string[] } } }>(
    'mutation { createContent(parentId: 2, classIdentifier: "showcase", fields: [{ identifier: "title", value: "Made" }, { identifier: "colour", value: "Blue" }, { identifier: "count", value: "42" }, { identifier: "keywords", value: "x, y" }]) { content { name ... on showcase { colour { name } count keywords } } } }',
  );
  assert.deepEqual(made.createContent.content, { name: 'Made', colour: [{ name: 'Blue' }], count: 42, keywords: ['x', 'y'] });
});
