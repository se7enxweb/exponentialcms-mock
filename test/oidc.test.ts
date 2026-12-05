import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, createVerify, type JsonWebKey } from 'node:crypto';
import { createMockServer, mockSite, type MockIdTokenFault } from '../src/index.js';

const SITE = 'http://127.0.0.1:8080';
const ISSUER = `${SITE}/oidc`;
const REDIRECT = 'http://localhost:3000/auth/oidc/callback';
const VERIFIER = 'w'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

function oidcMock() {
  return createMockServer({
    site: mockSite(),
    oidc: {
      clients: [{ clientId: 'app', clientSecret: 'app-secret', redirectUris: [REDIRECT] }],
      users: [{ login: 'ada', password: 'lovelace', sub: 'user-ada', email: 'ada@example.org', name: 'Ada' }],
    },
  });
}

type Mock = ReturnType<typeof oidcMock>;

async function signIn(mock: Mock, extra: Record<string, string> = {}): Promise<Response> {
  const body = new URLSearchParams({
    response_type: 'code',
    client_id: 'app',
    redirect_uri: REDIRECT,
    scope: 'openid profile email',
    state: 'st4te',
    nonce: 'n0nce-of-the-request',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    login: 'ada',
    password: 'lovelace',
    ...extra,
  });
  return mock.handle(new Request(`${ISSUER}/authorize`, { method: 'POST', body }));
}

async function exchange(mock: Mock, code: string, fields: Record<string, string> = {}): Promise<Response> {
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: VERIFIER, client_id: 'app', client_secret: 'app-secret', ...fields });
  return mock.handle(new Request(`${ISSUER}/token`, { method: 'POST', body }));
}

async function idTokenOf(mock: Mock): Promise<string> {
  const res = await signIn(mock);
  const code = new URL(res.headers.get('Location') ?? '').searchParams.get('code') ?? '';
  const body = (await (await exchange(mock, code)).json()) as { id_token: string };
  return body.id_token;
}

function parts(token: string): { header: Record<string, unknown>; claims: Record<string, unknown>; input: string; signature: Buffer } {
  const [h = '', p = '', s = ''] = token.split('.');
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString()) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>,
    input: `${h}.${p}`,
    signature: Buffer.from(s, 'base64url'),
  };
}

async function verifies(mock: Mock, token: string): Promise<boolean> {
  const jwks = (await (await mock.handle(new Request(`${ISSUER}/jwks`))).json()) as { keys: (JsonWebKey & { kid: string })[] };
  const { header, input, signature } = parts(token);
  const jwk = jwks.keys.find((k) => k.kid === header['kid']);
  assert.ok(jwk, 'the kid is in the JWKS');
  return createVerify('RSA-SHA256').update(input).verify(createPublicKey({ key: jwk, format: 'jwk' }), signature);
}

test('discovery names the issuer (the mock origin plus /oidc) and endpoints below it; the JWKS has one RS256 key', async () => {
  const mock = oidcMock();
  const res = await mock.handle(new Request(`${ISSUER}/.well-known/openid-configuration`));
  assert.equal(res.status, 200);
  const doc = (await res.json()) as Record<string, unknown>;
  assert.equal(doc['issuer'], ISSUER);
  assert.equal(doc['jwks_uri'], `${ISSUER}/jwks`);
  assert.equal(doc['token_endpoint'], `${ISSUER}/token`);
  assert.deepEqual(doc['id_token_signing_alg_values_supported'], ['RS256']);
  const jwks = (await (await mock.handle(new Request(`${ISSUER}/jwks`))).json()) as { keys: Record<string, unknown>[] };
  assert.equal(jwks.keys.length, 1);
  assert.equal(jwks.keys[0]?.['alg'], 'RS256');
  assert.equal(jwks.keys[0]?.['kid'], mock.oidc?.kid);
  assert.equal(jwks.keys[0]?.['d'], undefined, 'no private part');
});

test('without the option the provider answers 404', async () => {
  const mock = createMockServer({ site: mockSite() });
  assert.equal((await mock.handle(new Request(`${ISSUER}/.well-known/openid-configuration`))).status, 404);
});

test('the code grant gives a valid RS256 id_token with the nonce, aud and iss; userinfo answers the subject', async () => {
  const mock = oidcMock();
  const form = await mock.handle(new Request(`${ISSUER}/authorize?client_id=app&redirect_uri=${encodeURIComponent(REDIRECT)}&response_type=code&scope=openid&code_challenge=${CHALLENGE}&code_challenge_method=S256`));
  assert.equal(form.status, 200);
  assert.match(await form.text(), /name="password" type="password"/);
  const wrong = await signIn(mock, { password: 'nope' });
  assert.equal(wrong.status, 401);
  const res = await signIn(mock);
  assert.equal(res.status, 302);
  const back = new URL(res.headers.get('Location') ?? '');
  assert.equal(back.searchParams.get('state'), 'st4te');
  const code = back.searchParams.get('code') ?? '';
  const tokenRes = await exchange(mock, code);
  assert.equal(tokenRes.status, 200);
  const body = (await tokenRes.json()) as { access_token: string; id_token: string; token_type: string };
  assert.equal(body.token_type, 'Bearer');
  const { header, claims } = parts(body.id_token);
  assert.equal(header['alg'], 'RS256');
  assert.equal(claims['iss'], ISSUER);
  assert.equal(claims['aud'], 'app');
  assert.equal(claims['sub'], 'user-ada');
  assert.equal(claims['nonce'], 'n0nce-of-the-request');
  assert.equal(claims['email'], 'ada@example.org');
  assert.ok((claims['exp'] as number) > Date.now() / 1000);
  assert.ok(await verifies(mock, body.id_token));
  // the code is used once
  assert.equal((await exchange(mock, code)).status, 400);
  const info = await mock.handle(new Request(`${ISSUER}/userinfo`, { headers: { Authorization: `Bearer ${body.access_token}` } }));
  assert.deepEqual(await info.json(), { sub: 'user-ada', email: 'ada@example.org', name: 'Ada' });
  // revoked: userinfo refuses the token
  await mock.handle(new Request(`${ISSUER}/revoke`, { method: 'POST', body: new URLSearchParams({ token: body.access_token }) }));
  assert.equal((await mock.handle(new Request(`${ISSUER}/userinfo`, { headers: { Authorization: `Bearer ${body.access_token}` } }))).status, 401);
});

test('refusals: unknown client, unregistered redirect_uri, no openid scope, wrong secret, wrong verifier', async () => {
  const mock = oidcMock();
  assert.equal((await signIn(mock, { client_id: 'other' })).status, 400);
  assert.equal((await signIn(mock, { redirect_uri: 'https://evil.example/cb' })).status, 400);
  const noOpenid = new URL((await signIn(mock, { scope: 'profile' })).headers.get('Location') ?? '');
  assert.equal(noOpenid.searchParams.get('error'), 'invalid_scope');
  const code = (): Promise<string> => signIn(mock).then((r) => new URL(r.headers.get('Location') ?? '').searchParams.get('code') ?? '');
  assert.equal((await exchange(mock, await code(), { client_secret: 'wrong' })).status, 401);
  assert.equal((await exchange(mock, await code(), { code_verifier: 'x'.repeat(43) })).status, 400);
});

test('faultNextIdToken makes exactly the next id_token wrong in the way asked for', async () => {
  const mock = oidcMock();
  const expected: Record<MockIdTokenFault, (c: Record<string, unknown>) => boolean> = {
    signature: () => true,
    nonce: (c) => typeof c['nonce'] === 'string' && c['nonce'] !== 'n0nce-of-the-request',
    audience: (c) => c['aud'] !== 'app',
    expired: (c) => (c['exp'] as number) < Date.now() / 1000,
    issuer: (c) => c['iss'] !== ISSUER,
  };
  for (const fault of Object.keys(expected) as MockIdTokenFault[]) {
    mock.oidc?.faultNextIdToken(fault);
    const token = await idTokenOf(mock);
    const { claims } = parts(token);
    assert.ok(expected[fault](claims), fault);
    assert.equal(await verifies(mock, token), fault !== 'signature', `${fault}: signature`);
    assert.equal(mock.oidc?.issued.at(-1)?.fault, fault);
    // the next one is right again
    const good = await idTokenOf(mock);
    assert.ok(await verifies(mock, good));
    assert.equal(parts(good).claims['nonce'], 'n0nce-of-the-request');
  }
  mock.reset();
  assert.equal(mock.oidc?.issued.length, 0);
});
