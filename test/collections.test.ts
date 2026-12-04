import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExponentialGraphQLError } from '@exponentialcms/client';
import { DEFAULT_SCHEMA, createMockServer, mockSite, startMockServer, validateCollectedValue, type ClassFieldInfo, type MockServerOptions } from '../src/index.js';
import { READ_KEY, WRITE_KEY, clientOf, post } from './helpers.js';

const SUBMIT = `mutation SubmitCollection($contentId: Int!, $fields: [CollectionFieldInput!]!, $honeypot: String, $captchaToken: String, $idempotencyKey: String) {
  submitCollection(contentId: $contentId, fields: $fields, honeypot: $honeypot, captchaToken: $captchaToken, idempotencyKey: $idempotencyKey) { status collectionId redirectUrl }
}`;

const VALID = [
  { identifier: 'sender_name', value: 'Ada' },
  { identifier: 'subject', value: 'Hello' },
  { identifier: 'message', value: 'A message.' },
  { identifier: 'email', value: 'ada@example.com' },
];

/** Contact (object 50, a feedback form) and Hidden form (51, hidden). */
function formMock(options: MockServerOptions = {}) {
  return createMockServer({
    site: mockSite()
      .content('feedback_form', { name: 'Contact', description: '<p>Write to us.</p>' })
      .content('feedback_form', { name: 'Hidden form', hidden: true })
      .folder({ name: 'Not a form' }),
    keys: [
      { key: WRITE_KEY, scopes: ['graphql:read', 'graphql:write'] },
      { key: READ_KEY, scopes: ['graphql:read'] },
      { key: 'expk_public', scopes: ['graphql:read'], public: true, userId: 10 },
    ],
    ...options,
  });
}

/** The extensions of each error, without the request id. */
function codes(error: unknown): unknown {
  if (!(error instanceof ExponentialGraphQLError)) return error;
  return error.errors.map((e) => {
    const rest: Record<string, unknown> = { ...e.extensions };
    delete rest['requestId'];
    return rest;
  });
}

test('submitCollection: an anonymous caller collects without AnonymousMutations, and never learns the id', async () => {
  const mock = formMock();
  const answer = await clientOf(mock).request<{ submitCollection: unknown }>(SUBMIT, { contentId: 50, fields: VALID });
  assert.deepEqual(answer.submitCollection, { status: 'COLLECTED', collectionId: null, redirectUrl: null });
  const [stored] = mock.collections(50);
  assert.equal(stored?.values['email'], 'ada@example.com');
  assert.equal(stored?.creator, 'ip:local');
  // a signed-in user learns the id
  const signedIn = await clientOf(mock, { key: WRITE_KEY }).request<{ submitCollection: { collectionId: number } }>(SUBMIT, { contentId: 50, fields: VALID });
  assert.equal(signedIn.submitCollection.collectionId, 2);
  // another mutation in the same operation is not open
  const mixed = await post(mock, { query: 'mutation { submitCollection(contentId: 50, fields: []) { status } hideContent(nodeId: 60) { status } }' });
  assert.equal((mixed.json['errors'] as { extensions: { code: string } }[])[0]?.extensions.code, 'FORBIDDEN');
  const read = await post(mock, { query: SUBMIT, variables: { contentId: 50, fields: VALID } }, { Authorization: `Bearer expk_public` });
  assert.equal((read.json['errors'] as { extensions: { code: string } }[])[0]?.extensions.code, 'FORBIDDEN');
});

test('submitCollection: every field validated before anything is stored, errors by field and code without values', async () => {
  const mock = formMock({ classes: { contentClasses: [{ identifier: 'feedback_form', typeName: 'feedback_form', fields: [
    { identifier: 'name', fieldName: 'name_field', datatype: 'ezstring', required: true },
    { identifier: 'sender_name', fieldName: 'sender_name', datatype: 'ezstring', required: true, informationCollector: true, constraints: { maxLength: 5 } },
    { identifier: 'subject', fieldName: 'subject', datatype: 'ezstring', required: true, informationCollector: true },
    { identifier: 'message', fieldName: 'message', datatype: 'eztext', required: true, informationCollector: true },
    { identifier: 'email', fieldName: 'email', datatype: 'ezemail', required: true, informationCollector: true },
  ] }] } });
  const client = clientOf(mock);
  const error = await client
    .request(SUBMIT, { contentId: 50, fields: [
      { identifier: 'sender_name', value: 'Ada Lovelace' },
      { identifier: 'subject', value: '   ' },
      { identifier: 'email', value: 'ada@example.com\nBcc: x@example.org' },
      { identifier: 'name', value: 'x' },
      { identifier: 'nope', value: 'x' },
    ] })
    .catch((e: unknown) => e);
  assert.ok(error instanceof ExponentialGraphQLError);
  assert.equal(error.errors[0]?.extensions?.code, 'BAD_USER_INPUT');
  assert.deepEqual(
    (error.errors[0]?.extensions?.['fieldErrors'] as { field: string; code: string }[]).map((f) => [f.field, f.code]),
    [['name', 'NOT_COLLECTOR'], ['nope', 'UNKNOWN_FIELD'], ['sender_name', 'TOO_LONG'], ['subject', 'REQUIRED'], ['message', 'REQUIRED'], ['email', 'INVALID_EMAIL']],
  );
  assert.doesNotMatch(JSON.stringify(error.errors), /Lovelace|Bcc/);
  assert.equal(mock.collections().length, 0);
});

test('submitCollection: NOT_FOUND for hidden content and a missing id, BAD_USER_INPUT for a class without collectors', async () => {
  const client = clientOf(formMock());
  assert.deepEqual(codes(await client.request(SUBMIT, { contentId: 51, fields: VALID }).catch((e: unknown) => e)), [{ code: 'NOT_FOUND' }]);
  assert.deepEqual(codes(await client.request(SUBMIT, { contentId: 999, fields: VALID }).catch((e: unknown) => e)), [{ code: 'NOT_FOUND' }]);
  assert.deepEqual(codes(await client.request(SUBMIT, { contentId: 52, fields: VALID }).catch((e: unknown) => e)), [{ code: 'BAD_USER_INPUT', reason: 'not_a_form' }]);
});

test('submitCollection: the honeypot answers COLLECTED and stores nothing; the idempotency key answers the first answer again', async () => {
  const mock = formMock();
  const client = clientOf(mock);
  const bot = await client.request<{ submitCollection: unknown }>(SUBMIT, { contentId: 50, fields: VALID, honeypot: 'http://spam.example' });
  assert.deepEqual(bot.submitCollection, { status: 'COLLECTED', collectionId: null, redirectUrl: null });
  assert.equal(mock.collections().length, 0);
  await client.request(SUBMIT, { contentId: 50, fields: VALID, idempotencyKey: 'key-0000001' });
  await client.request(SUBMIT, { contentId: 50, fields: VALID, idempotencyKey: 'key-0000001' });
  assert.equal(mock.collections().length, 1);
  assert.deepEqual(codes(await client.request(SUBMIT, { contentId: 50, fields: VALID, idempotencyKey: 'short' }).catch((e: unknown) => e)), [{ code: 'BAD_USER_INPUT', reason: 'idempotency_key' }]);
});

test('submitCollection: limits per caller answer RATE_LIMITED with retryAfter; another address has its own', async () => {
  let now = Date.parse('2026-12-01T10:00:00Z');
  const mock = formMock({ collections: { perCaller: 2, windowSeconds: 60, trustedProxies: ['local'] }, now: () => new Date(now) });
  const send = (address: string) => post(mock, { query: SUBMIT, variables: { contentId: 50, fields: VALID } }, { 'X-Forwarded-For': address });
  assert.equal((await send('192.0.2.1')).json['errors'], undefined);
  assert.equal((await send('192.0.2.1')).json['errors'], undefined);
  const third = await send('192.0.2.1');
  assert.deepEqual((third.json['errors'] as { extensions: unknown }[])[0]?.extensions, { code: 'RATE_LIMITED', retryAfter: 60, requestId: third.headers.get('x-request-id') });
  assert.equal((await send('192.0.2.2')).json['errors'], undefined);
  now += 61_000;
  assert.equal((await send('192.0.2.1')).json['errors'], undefined);
});

test('submitCollection: anonymous data off, captcha, unique and overwrite, redirects', async () => {
  const off = formMock({ collections: { anonymous: { feedback_form: false } } });
  assert.deepEqual(codes(await clientOf(off).request(SUBMIT, { contentId: 50, fields: VALID }).catch((e: unknown) => e)), [{ code: 'FORBIDDEN', reason: 'anonymous' }]);

  const captcha = formMock({ collections: { captchaClasses: ['feedback_form'], redirects: { feedback_form: '/thanks' } } });
  const missing = await clientOf(captcha).request(SUBMIT, { contentId: 50, fields: VALID }).catch((e: unknown) => e);
  assert.ok(missing instanceof ExponentialGraphQLError);
  assert.deepEqual(missing.errors[0]?.extensions?.['fieldErrors'], [{ field: 'captcha', code: 'CAPTCHA', message: 'The captcha was not solved.' }]);
  const solved = await clientOf(captcha).request<{ submitCollection: { redirectUrl: string } }>(SUBMIT, { contentId: 50, fields: VALID, captchaToken: 'test-captcha-pass' });
  assert.equal(solved.submitCollection.redirectUrl, '/thanks');

  const unique = formMock({ collections: { userData: 'unique' } });
  await clientOf(unique, { key: WRITE_KEY }).request(SUBMIT, { contentId: 50, fields: VALID });
  assert.deepEqual(codes(await clientOf(unique, { key: WRITE_KEY }).request(SUBMIT, { contentId: 50, fields: VALID }).catch((e: unknown) => e)), [{ code: 'BAD_USER_INPUT', reason: 'already_collected' }]);
  // anonymous callers have no identity to be unique by
  await clientOf(unique).request(SUBMIT, { contentId: 50, fields: VALID });
  await clientOf(unique).request(SUBMIT, { contentId: 50, fields: VALID });
  assert.equal(unique.collections().length, 3);

  const overwrite = formMock({ collections: { userData: 'overwrite' } });
  const first = await clientOf(overwrite, { key: WRITE_KEY }).request<{ submitCollection: { status: string; collectionId: number } }>(SUBMIT, { contentId: 50, fields: VALID });
  const second = await clientOf(overwrite, { key: WRITE_KEY }).request<{ submitCollection: { status: string; collectionId: number } }>(SUBMIT, {
    contentId: 50,
    fields: VALID.map((f) => (f.identifier === 'subject' ? { ...f, value: 'Changed' } : f)),
  });
  assert.equal(first.submitCollection.status, 'COLLECTED');
  assert.deepEqual(second.submitCollection, { status: 'UPDATED', collectionId: first.submitCollection.collectionId, redirectUrl: null });
  assert.equal(overwrite.collections()[0]?.values['subject'], 'Changed');
});

test('contentClasses answers informationCollector and constraints; a schema without the piece has no submitCollection', async () => {
  const mock = formMock();
  const answer = await clientOf(mock, { key: READ_KEY }).request<{ contentClasses: { identifier: string; fields: { identifier: string; informationCollector: boolean; constraints: { maxLength: number | null; multiple: boolean } }[] }[] }>(
    '{ contentClasses(identifiers: ["feedback_form"]) { identifier fields { identifier informationCollector constraints { maxLength multiple } } } }',
  );
  const fields = answer.contentClasses[0]?.fields ?? [];
  assert.deepEqual(fields.filter((f) => f.informationCollector).map((f) => f.identifier), ['sender_name', 'subject', 'message', 'email']);
  assert.deepEqual(fields[0]?.constraints, { maxLength: null, multiple: false });
  const without = createMockServer({ schema: DEFAULT_SCHEMA.replace(/\n {2}"Proposed kernel piece \(not in Exponential 6\.0\.15\)[\s\S]*?\): CollectionPayload\n/, '\n') });
  const refused = await post(without, { query: SUBMIT, variables: { contentId: 50, fields: VALID } });
  assert.equal((refused.json['errors'] as { extensions: { code: string } }[])[0]?.extensions.code, 'VALIDATION');
});

test('validateCollectedValue: the kernel rules of each datatype', () => {
  const field = (datatype: string, more: Partial<ClassFieldInfo> = {}): ClassFieldInfo => ({
    identifier: 'f', fieldName: 'f', name: 'F', description: '', datatype, graphqlType: 'String', mapped: true, required: false, translatable: false, searchable: false,
    options: [{ id: 1, name: 'One' }, { id: 2, name: 'Two' }], informationCollector: true,
    constraints: { maxLength: null, minValue: null, maxValue: null, multiple: false, defaultValue: null }, ...more,
  });
  const code = (f: ClassFieldInfo, v: string | undefined) => validateCollectedValue(f, v)?.code;
  assert.equal(code(field('ezinteger', { constraints: { maxLength: null, minValue: 1, maxValue: 10, multiple: false, defaultValue: null } }), '11'), 'OUT_OF_RANGE');
  assert.equal(code(field('ezinteger'), '007'), undefined);
  assert.equal(code(field('ezinteger'), '1.5'), 'NOT_INTEGER');
  assert.equal(code(field('ezinteger'), '2147483648'), 'OUT_OF_RANGE');
  assert.equal(code(field('ezboolean', { required: true }), '0'), 'REQUIRED');
  assert.equal(code(field('ezboolean', { required: true }), '1'), undefined);
  assert.equal(code(field('ezboolean'), 'yes'), 'INVALID_VALUE');
  assert.equal(code(field('ezselection'), '1,2'), 'INVALID_VALUE');
  assert.equal(code(field('ezselection', { constraints: { maxLength: null, minValue: null, maxValue: null, multiple: true, defaultValue: null } }), '1,2'), undefined);
  assert.equal(code(field('ezselection'), '3'), 'UNKNOWN_OPTION');
  assert.equal(code(field('ezselection', { required: true }), ''), 'REQUIRED');
  assert.equal(code(field('ezdate'), '2026-02-30'), 'INVALID_DATE');
  assert.equal(code(field('ezdate'), '2028-02-29'), undefined);
  assert.equal(code(field('ezdatetime'), '2026-02-01T24:00'), 'INVALID_DATE');
  assert.equal(code(field('eztime'), '23:59'), undefined);
  assert.equal(code(field('ezcountry'), 'DE'), undefined);
  assert.equal(code(field('ezcountry'), 'de'), 'INVALID_VALUE');
  assert.equal(code(field('ezemail'), 'a@b'), 'INVALID_EMAIL');
  assert.equal(code(field('ezemail'), ' ada@example.com '), undefined);
  assert.equal(code(field('ezstring', { constraints: { maxLength: 2, minValue: null, maxValue: null, multiple: false, defaultValue: null } }), 'äö'), undefined);
  assert.equal(code(field('ezfloat'), '1'), 'INVALID_VALUE');
});

test('submitCollection: X-Forwarded-For counts only from a trusted proxy or a collect:proxy key; else the socket address', async () => {
  const send = (mock: ReturnType<typeof formMock>, address: string, key?: string) =>
    post(mock, { query: SUBMIT, variables: { contentId: 50, fields: VALID } }, { 'X-Forwarded-For': address, ...(key ? { Authorization: `Bearer ${key}` } : {}) });
  const untrusted = formMock({ collections: { perCaller: 1 } });
  assert.equal((await send(untrusted, '192.0.2.1')).json['errors'], undefined);
  const spoofed = await send(untrusted, '192.0.2.99');
  assert.equal((spoofed.json['errors'] as { extensions: { code: string } }[])[0]?.extensions.code, 'RATE_LIMITED', 'a forged address is not a new caller');
  assert.equal(untrusted.collections()[0]?.creator, 'ip:local');
  const proxied = formMock({ collections: { perCaller: 1 }, keys: [{ key: 'expk_proxy', scopes: ['graphql:read', 'graphql:write', 'collect:proxy'], userId: 10 }] });
  assert.equal((await send(proxied, '192.0.2.1', 'expk_proxy')).json['errors'], undefined);
  assert.equal((await send(proxied, '192.0.2.2', 'expk_proxy')).json['errors'], undefined, 'a collect:proxy key passes the visitor address');
  const server = await startMockServer({ mock: formMock({ collections: { perCaller: 1 } }) });
  try {
    const answer = await fetch(`${server.url}/api/graphql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.7' },
      body: JSON.stringify({ query: SUBMIT, variables: { contentId: 50, fields: VALID } }),
    });
    assert.equal(answer.status, 200);
    assert.match(server.mock.collections()[0]?.creator ?? '', /^ip:(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/, 'the socket address over HTTP');
  } finally {
    await server.close();
  }
});

test('submitCollection: the kernel range messages and posted numbers with spaces', async () => {
  const field = (min: number | null, max: number | null) => ({
    identifier: 'n', fieldName: 'n', name: 'N', description: '', datatype: 'ezinteger', graphqlType: 'Int', mapped: true, required: true, translatable: false, searchable: false,
    options: [], informationCollector: true, constraints: { maxLength: null, minValue: min, maxValue: max, multiple: false, defaultValue: null },
  });
  assert.equal(validateCollectedValue(field(5, null), '4')?.message, 'The number must be greater than 5');
  assert.equal(validateCollectedValue(field(null, 5), '6')?.message, 'The number must be less than 5');
  assert.equal(validateCollectedValue(field(1, 5), '6')?.message, 'The number is not within the required range 1 - 5');
  assert.equal(validateCollectedValue(field(null, null), '1 000'), undefined);
  assert.equal(validateCollectedValue(field(null, null), '  ')?.code, 'REQUIRED');
  const date = { ...field(null, null), datatype: 'ezdate', required: false };
  assert.equal(validateCollectedValue(date, '0050-02-28'), undefined);
  assert.equal(validateCollectedValue(date, '0000-01-01')?.code, 'INVALID_DATE');
  const text = { ...field(null, null), datatype: 'eztext', required: false };
  assert.equal(validateCollectedValue(text, '\u{1D11E}'.repeat(65535)), undefined, 'characters, not UTF-16 units');
  assert.equal(validateCollectedValue(text, 'x'.repeat(65536))?.code, 'TOO_LONG');
});
