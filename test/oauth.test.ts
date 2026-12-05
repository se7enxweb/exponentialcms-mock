import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createMockServer, mockSite } from '../src/index.js';

const SITE = 'http://127.0.0.1:8080';
const REDIRECT = 'http://localhost:3000/auth/callback';
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

function oauthMock() {
  return createMockServer({
    site: mockSite(),
    oauth: {
      clients: [{ clientId: 'app', clientSecret: 'app-secret', redirectUris: [REDIRECT] }],
      users: [{ login: 'editor', password: 'publish', userId: 14 }],
    },
  });
}

function authorizeParams(extra: Record<string, string> = {}): URLSearchParams {
  return new URLSearchParams({
    response_type: 'code',
    client_id: 'app',
    redirect_uri: REDIRECT,
    state: 'st4te',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    ...extra,
  });
}

async function signIn(mock: ReturnType<typeof oauthMock>, password = 'publish'): Promise<Response> {
  const body = authorizeParams({ login: 'editor', password });
  return mock.handle(new Request(`${SITE}/site/oauth/authorize`, { method: 'POST', body }));
}

async function token(mock: ReturnType<typeof oauthMock>, fields: Record<string, string>): Promise<Response> {
  return mock.handle(new Request(`${SITE}/api/auth/v1/oauth/token`, { method: 'POST', body: new URLSearchParams(fields) }));
}

test('the authorization view shows a login form that carries the request, never cached or framed', async () => {
  const mock = oauthMock();
  const res = await mock.handle(new Request(`${SITE}/oauth/authorize?${authorizeParams().toString()}`));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
  const html = await res.text();
  assert.match(html, /<input type="hidden" name="code_challenge" value="[A-Za-z0-9_-]{43}">/);
  assert.match(html, /name="password" type="password"/);
});

test('code, PKCE, token, GraphQL as the user; a code is used once', async () => {
  const mock = oauthMock();
  const wrong = await signIn(mock, 'nope');
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /wrong/);
  const res = await signIn(mock);
  assert.equal(res.status, 302);
  const back = new URL(res.headers.get('Location') ?? '');
  assert.equal(`${back.origin}${back.pathname}`, REDIRECT);
  assert.equal(back.searchParams.get('state'), 'st4te');
  const code = back.searchParams.get('code') ?? '';
  const exchange = { grant_type: 'authorization_code', client_id: 'app', client_secret: 'app-secret', code, redirect_uri: REDIRECT, code_verifier: VERIFIER };
  const answer = await token(mock, exchange);
  assert.equal(answer.status, 200);
  const tokens = (await answer.json()) as Record<string, unknown>;
  assert.equal(tokens['token_type'], undefined, 'like the kernel: no token_type');
  assert.equal(tokens['expires_in'], 3600);
  assert.match(String(tokens['access_token']), /^mockat_/);
  const again = await token(mock, exchange);
  assert.equal(again.status, 400);
  assert.match(await again.text(), /^invalid_grant/);
  const graphql = await mock.handle(
    new Request(`${SITE}/api/graphql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${String(tokens['access_token'])}` },
      body: JSON.stringify({ query: '{ currentUser { id } }' }),
    }),
  );
  assert.equal(graphql.status, 200);
  assert.equal(mock.lastRequest?.user?.signedInBy, 'token');
  assert.equal(mock.lastRequest?.user?.id, 14);
});

test('a wrong verifier, secret or redirect_uri is refused', async () => {
  const mock = oauthMock();
  const codeOf = async (): Promise<string> => new URL((await signIn(mock)).headers.get('Location') ?? '').searchParams.get('code') ?? '';
  const base = { grant_type: 'authorization_code', client_id: 'app', client_secret: 'app-secret', redirect_uri: REDIRECT, code_verifier: VERIFIER };
  assert.match(await (await token(mock, { ...base, code: await codeOf(), code_verifier: 'w'.repeat(43) })).text(), /code_verifier/);
  const badSecret = await token(mock, { ...base, code: await codeOf(), client_secret: 'other' });
  assert.equal(badSecret.status, 401);
  assert.match(await (await token(mock, { ...base, code: await codeOf(), redirect_uri: 'http://localhost:3000/x' })).text(), /redirect_uri/);
  assert.equal((await token(mock, { client_id: 'app' })).status, 400);
});

test('refresh tokens rotate: the old one is gone', async () => {
  const mock = oauthMock();
  const code = new URL((await signIn(mock)).headers.get('Location') ?? '').searchParams.get('code') ?? '';
  const first = (await (await token(mock, { grant_type: 'authorization_code', client_id: 'app', client_secret: 'app-secret', code, redirect_uri: REDIRECT, code_verifier: VERIFIER })).json()) as Record<string, string>;
  const refresh = { grant_type: 'refresh_token', client_id: 'app', client_secret: 'app-secret', refresh_token: first['refresh_token'] ?? '' };
  const second = await token(mock, refresh);
  assert.equal(second.status, 200);
  assert.notEqual(((await second.json()) as Record<string, string>)['refresh_token'], first['refresh_token']);
  const reused = await token(mock, refresh);
  assert.equal(reused.status, 400);
  assert.equal(await reused.text(), 'Specified refresh-token does not exist.');
});

test('an unknown client or end point is never redirected to; a request without PKCE S256 is sent back with an error', async () => {
  const mock = oauthMock();
  const unknown = await mock.handle(new Request(`${SITE}/oauth/authorize?${authorizeParams({ redirect_uri: 'https://evil.example/cb' }).toString()}`));
  assert.equal(unknown.status, 400);
  assert.equal(unknown.headers.get('Location'), null);
  const plain = await mock.handle(new Request(`${SITE}/oauth/authorize?${authorizeParams({ code_challenge_method: 'plain' }).toString()}`));
  assert.equal(plain.status, 302);
  assert.equal(new URL(plain.headers.get('Location') ?? '').searchParams.get('error'), 'invalid_request');
});

test('without the option, the paths answer 404', async () => {
  const mock = createMockServer({ site: mockSite() });
  assert.equal((await mock.handle(new Request(`${SITE}/oauth/authorize`))).status, 404);
});

test('social sign-in: the site page signs the provider user in, and the authorization answers with a code', async () => {
  const mock = createMockServer({
    site: mockSite(),
    oauth: {
      clients: [{ clientId: 'app', clientSecret: 'app-secret', redirectUris: [REDIRECT] }],
      users: [{ login: 'editor', password: 'publish', userId: 14 }],
      social: { google: 'editor' },
    },
  });
  const back = `/oauth/authorize?${authorizeParams().toString()}`;
  const unknown = await mock.handle(new Request(`${SITE}/site/user2fa/oauth/github?RedirectURI=${encodeURIComponent(back)}`));
  assert.equal(unknown.status, 404);
  for (const bad of ['//evil.example/x', 'https://evil.example/', '/\\evil.example']) {
    const refused = await mock.handle(new Request(`${SITE}/site/user2fa/oauth/google?RedirectURI=${encodeURIComponent(bad)}`));
    assert.equal(refused.status, 400, bad);
  }
  const social = await mock.handle(new Request(`${SITE}/site/user2fa/oauth/google?RedirectURI=${encodeURIComponent(back)}`));
  assert.equal(social.status, 302);
  const location = new URL(social.headers.get('Location') ?? '');
  assert.equal(location.pathname, '/site/oauth/authorize');
  const cookie = (social.headers.get('Set-Cookie') ?? '').split(';')[0] ?? '';
  assert.match(social.headers.get('Set-Cookie') ?? '', /HttpOnly/);
  // without the session the form is shown; with it, a code at once
  assert.equal((await mock.handle(new Request(location.href))).status, 200);
  const res = await mock.handle(new Request(location.href, { headers: { Cookie: cookie } }));
  assert.equal(res.status, 302);
  const code = new URL(res.headers.get('Location') ?? '').searchParams.get('code') ?? '';
  const tokens = await token(mock, { grant_type: 'authorization_code', client_id: 'app', client_secret: 'app-secret', code, redirect_uri: REDIRECT, code_verifier: VERIFIER });
  assert.equal(tokens.status, 200);
  // a made-up session cookie is not a sign-in
  assert.equal((await mock.handle(new Request(location.href, { headers: { Cookie: 'mock_site_session=mocksess_forged' } }))).status, 200);
});
