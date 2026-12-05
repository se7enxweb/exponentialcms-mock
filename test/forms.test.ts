import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockServer, mockSite, type MockServer, type MockServerOptions } from '../src/index.js';
import { BASE } from './helpers.js';

const API = `${BASE}/api/content/v1/forms/forms`;
const VALID = { sender_name: 'Ada', subject: 'Hello', message: 'A message.', email: 'ada@example.com' };

/** Contact (object 50, node 60, a feedback form), Hidden form (51, node 61, hidden), Not a form (52, node 62). */
function formsMock(options: MockServerOptions = {}): MockServer {
  return createMockServer({
    site: mockSite()
      .content('feedback_form', { name: 'Contact', description: '<p>Write to us.</p>' })
      .content('feedback_form', { name: 'Hidden form', hidden: true })
      .folder({ name: 'Not a form' }),
    keys: [
      { key: 'expk_edit', scopes: ['read', 'edit'] },
      { key: 'expk_read', scopes: ['read'] },
      { key: 'expk_public', scopes: ['read'], public: true, userId: 10 },
    ],
    forms: { fields: { feedback_form: [{ identifier: 'recipient', name: 'Recipient', type: 'ezemail' }] }, hiddenFields: ['feedback_form/recipient'] },
    ...options,
  });
}

async function call(mock: MockServer, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await mock.fetch(`${API}${path}`, {
    method,
    headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

test('forms.definition: the shown collector fields, the schema of a submission, never a hidden field', async () => {
  const mock = formsMock();
  const { status, json, headers } = await call(mock, 'GET', '/60');
  assert.equal(status, 200);
  assert.equal(json['nodeId'], 60);
  assert.equal(json['objectId'], 50);
  assert.equal(json['name'], 'Contact');
  assert.equal(json['classIdentifier'], 'feedback_form');
  assert.equal(json['collectorType'], 'feedback');
  assert.equal(json['anonymous'], true);
  assert.equal(json['handling'], 'multiple');
  assert.equal(json['apiSubmittable'], true);
  const fields = json['fields'] as { identifier: string; type: string; required: boolean; supported: boolean }[];
  assert.deepEqual(fields.map((f) => f.identifier).sort(), ['email', 'message', 'sender_name', 'subject']);
  assert.ok(!JSON.stringify(json).includes('recipient'), 'the hidden recipient is not in the definition');
  const schema = json['schema'] as { properties: Record<string, { type: string; format?: string }>; required: string[]; additionalProperties: boolean };
  assert.equal(schema.properties['email']?.format, 'email');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual([...schema.required].sort(), ['email', 'message', 'sender_name', 'subject']);
  assert.equal(headers.get('x-exponential-cache-tags'), 'c50 l60');
  assert.ok(headers.get('x-exponential-schema'));
  // not a form, a hidden node, no node: 404 not_found (a hidden form is not revealed)
  for (const node of ['/62', '/61', '/999']) {
    const r = await call(mock, 'GET', node);
    assert.equal(r.status, 404, node);
    assert.equal(r.json['code'], 'not_found');
    assert.equal(r.headers.get('content-type'), 'application/problem+json');
  }
  assert.equal((await call(mock, 'GET', '/abc')).status, 400);
});

test('forms.submit: an anonymous submission is stored; the answer is collectionId, handling and mailSent', async () => {
  const mock = formsMock();
  const { status, json } = await call(mock, 'POST', '/60/submissions', { values: VALID });
  assert.equal(status, 200);
  assert.deepEqual(json, { collectionId: 1, handling: 'multiple', mailSent: true });
  const [stored] = mock.collections(50);
  assert.equal(stored?.values['email'], 'ada@example.com');
  // a field left out is sent empty, as the form sends an empty input (the hidden recipient too)
  assert.equal(stored?.values['recipient'], '');
  // with a key of the scope edit
  assert.equal((await call(mock, 'POST', '/60/submissions', { values: VALID }, { Authorization: 'Bearer expk_edit' })).status, 200);
});

test('forms.submit: refusals in the kernel order, never naming a value', async () => {
  const mock = formsMock();
  const invalid = await call(mock, 'POST', '/60/submissions', { values: { ...VALID, email: 'not-an-address-zz9' } });
  assert.equal(invalid.status, 422);
  assert.equal(invalid.json['code'], 'invalid');
  assert.deepEqual(invalid.json['errors'], [{ field: 'email', message: 'The email address is not valid.' }]);
  assert.ok(!JSON.stringify(invalid.json).includes('zz9'), 'no value in the answer');
  const missing = await call(mock, 'POST', '/60/submissions', { values: { email: 'ada@example.com' } });
  assert.equal(missing.status, 422);
  assert.deepEqual((missing.json['errors'] as { field: string }[]).map((e) => e.field).sort(), ['message', 'sender_name', 'subject']);
  const unknown = await call(mock, 'POST', '/60/submissions', { values: { ...VALID, nope: 'x-zz8' } });
  assert.equal(unknown.status, 422);
  assert.equal(unknown.json['code'], 'unknown_field');
  assert.deepEqual(unknown.json['errors'], [{ field: 'nope', message: 'This form does not offer this field.' }]);
  assert.ok(!JSON.stringify(unknown.json).includes('zz8'), 'no value in the answer');
  // a collector the site hides (the recipient) is not offered: refused, never stored or mailed
  const hidden = await call(mock, 'POST', '/60/submissions', { values: { ...VALID, recipient: 'attacker-zz7@evil.example' } });
  assert.equal(hidden.status, 422);
  assert.equal(hidden.json['code'], 'unknown_field');
  assert.deepEqual(hidden.json['errors'], [{ field: 'recipient', message: 'This form does not offer this field.' }]);
  assert.ok(!JSON.stringify(hidden.json).includes('zz7'), 'no value in the answer');
  assert.equal((await call(mock, 'POST', '/60/submissions', { values: VALID }, { Authorization: 'Bearer expk_public' })).status, 403);
  assert.equal((await call(mock, 'POST', '/60/submissions', { values: VALID }, { Authorization: 'Bearer expk_read' })).status, 403);
  assert.equal((await call(mock, 'POST', '/60/submissions', { values: VALID }, { Authorization: 'Bearer expk_unknown' })).status, 401);
  assert.equal((await call(mock, 'POST', '/60/submissions', '{not json')).status, 400);
  assert.equal((await call(mock, 'POST', '/60/submissions', { values: VALID, more: 1 })).status, 400);
  assert.equal((await call(mock, 'POST', '/61/submissions', { values: VALID })).status, 404);
  assert.equal((await call(mock, 'POST', '/60', { values: VALID })).status, 405);
  assert.equal(mock.collections(50).length, 0, 'nothing stored');
});

test('forms: mock.forms.refuseNext makes the next formsSubmit refuse a field with 422 unknown_field, once', async () => {
  const mock = formsMock({ forms: true });
  mock.forms?.refuseNext.push('email');
  const refused = await call(mock, 'POST', '/60/submissions', { values: VALID });
  assert.equal(refused.status, 422);
  assert.equal(refused.json['code'], 'unknown_field');
  assert.deepEqual(refused.json['errors'], [{ field: 'email', message: 'This form does not offer this field.' }]);
  assert.ok(!JSON.stringify(refused.json).includes('ada@example.com'), 'no value in the answer');
  assert.equal(mock.collections(50).length, 0, 'nothing stored');
  assert.deepEqual(mock.forms?.refuseNext, [], 'used once');
  assert.equal((await call(mock, 'POST', '/60/submissions', { values: VALID })).status, 200);
  assert.equal(mock.collections(50).length, 1);
});

test('forms: a required hidden field makes the form apiSubmittable false and formsSubmit 409 not_api_submittable', async () => {
  const mock = formsMock({ forms: { fields: { feedback_form: [{ identifier: 'recipient', type: 'ezemail', required: true }] }, hiddenFields: ['feedback_form/recipient'] } });
  const definition = await call(mock, 'GET', '/60');
  assert.equal(definition.json['apiSubmittable'], false);
  assert.ok(!JSON.stringify(definition.json).includes('recipient'));
  const refused = await call(mock, 'POST', '/60/submissions', { values: VALID });
  assert.equal(refused.status, 409);
  assert.equal(refused.json['code'], 'not_api_submittable');
  // a test changes the settings at run time
  mock.forms?.hiddenFields.splice(0);
  assert.equal((await call(mock, 'GET', '/60')).json['apiSubmittable'], true);
  mock.forms?.hiddenFields.push('*/email');
  assert.equal((await call(mock, 'GET', '/60')).json['apiSubmittable'], false);
});

test('forms: collect.ini rules (anonymous, unique) and the submissions for infocollector/read only', async () => {
  const mock = formsMock({ collections: { anonymous: false, userData: 'unique' } });
  const anonymous = await call(mock, 'POST', '/60/submissions', { values: VALID });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.json['code'], 'unauthorized');
  assert.equal((await call(mock, 'GET', '/60')).json['anonymous'], false);
  assert.equal((await call(mock, 'POST', '/60/submissions', { values: VALID }, { Authorization: 'Bearer expk_edit' })).status, 200);
  const twice = await call(mock, 'POST', '/60/submissions', { values: VALID }, { Authorization: 'Bearer expk_edit' });
  assert.equal(twice.status, 409);
  assert.equal(twice.json['code'], 'already_submitted');
  assert.equal((await call(mock, 'GET', '/60/submissions')).status, 403);
  const list = await call(mock, 'GET', '/60/submissions', undefined, { Authorization: 'Bearer expk_edit' });
  assert.equal(list.status, 200);
  assert.equal(list.json['total'], 1);
});

test('forms: off without the option, and the API rate limit answers 429 rate_limited', async () => {
  const off = createMockServer({ site: mockSite().content('feedback_form', { name: 'Contact' }) });
  assert.equal((await off.fetch(`${API}/60`)).status, 404);
  const mock = formsMock({ rateLimit: { anonymous: 2 } });
  await call(mock, 'GET', '/60');
  await call(mock, 'GET', '/60');
  const limited = await call(mock, 'GET', '/60');
  assert.equal(limited.status, 429);
  assert.equal(limited.json['code'], 'rate_limited');
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});
