/**
 * An external OpenID Connect provider (Google, Keycloak, Entra ID ...), for testing an app's sign-in with one: the
 * discovery document, the JWKS, a login form, the token endpoint with the code grant (PKCE S256 when the request
 * sent a challenge) and an RS256 id_token that carries the nonce of the request, the UserInfo endpoint and token
 * revocation. It lives below `/oidc` of the mock's address, so its issuer is `<mock url>/oidc`:
 *
 *   <issuer>/.well-known/openid-configuration   discovery
 *   <issuer>/jwks                                the public key (RS256, a kid)
 *   <issuer>/authorize                           the login form (GET) and the sign-in (POST), back with a code
 *   <issuer>/token                               POST: authorization_code (client_secret_post or _basic)
 *   <issuer>/userinfo                            GET with Bearer: the claims of the user
 *   <issuer>/revoke                              POST: forgets a token (RFC 7009, always 200)
 *
 * The negatives an app must refuse are made on purpose with {@link MockOidcProvider.faultNextIdToken}: the next
 * id_token is signed with another key, carries another nonce, audience or issuer, or has expired.
 *
 * Not modeled: refresh tokens, consent, prompt and max_age, dynamic registration, encrypted tokens.
 */

import { createHash, createSign, generateKeyPairSync, randomBytes, timingSafeEqual, type KeyObject } from 'node:crypto';

/**
 * A user who can sign in at the provider.
 *
 * @example
 * ```ts
 * import type { MockOidcUser } from '@exponentialcms/mock';
 *
 * const ada: MockOidcUser = { login: 'ada', password: 'test-password', sub: 'user-1', email: 'ada@example.com' };
 * ```
 */
export interface MockOidcUser {
  login: string;
  password: string;
  /** The subject (`sub`) of the user's id_token. */
  sub: string;
  email?: string;
  name?: string;
}

/**
 * An application registered with the provider.
 *
 * @example
 * ```ts
 * import type { MockOidcClient } from '@exponentialcms/mock';
 *
 * const app: MockOidcClient = { clientId: 'my-app', clientSecret: 'test-secret', redirectUris: ['http://localhost:3000/callback'] };
 * ```
 */
export interface MockOidcClient {
  clientId: string;
  /** A confidential client's secret; without one the client is public (PKCE only). */
  clientSecret?: string;
  /** A redirect_uri must be exactly one of these. */
  redirectUris: string[];
}

/**
 * The provider (option `oidc` of createMockServer).
 *
 * @example
 * ```ts
 * import { createMockServer, type MockOidcOptions } from '@exponentialcms/mock';
 *
 * const oidc: MockOidcOptions = {
 *   clients: [{ clientId: 'my-app', redirectUris: ['http://localhost:3000/callback'] }],
 *   users: [{ login: 'ada', password: 'test-password', sub: 'user-1' }],
 *   tokenSeconds: 300,
 * };
 * const mock = createMockServer({ oidc }); // issuer https://www.example.com/oidc
 * ```
 */
export interface MockOidcOptions {
  clients: MockOidcClient[];
  users: MockOidcUser[];
  /** How long an id_token and an access token live, in seconds (default 300). */
  tokenSeconds?: number;
  /** How long a code may wait for its exchange, in seconds (default 60, single use). */
  codeSeconds?: number;
}

/**
 * What {@link MockOidcProvider.faultNextIdToken} makes wrong in the next id_token.
 *
 * @example
 * ```ts
 * import type { MockIdTokenFault } from '@exponentialcms/mock';
 *
 * const fault: MockIdTokenFault = 'nonce';
 * mock.oidc?.faultNextIdToken(fault); // the app must refuse the next id_token
 * ```
 */
export type MockIdTokenFault = 'signature' | 'nonce' | 'audience' | 'expired' | 'issuer';

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string | undefined;
  nonce: string | undefined;
  scope: string;
  user: MockOidcUser;
  expiresAt: number;
}

/**
 * The path prefix of the provider; the issuer is the mock's origin plus this.
 *
 * @example
 * ```ts
 * import { OIDC_PREFIX } from '@exponentialcms/mock';
 *
 * const issuer = `https://www.example.com${OIDC_PREFIX}`; // https://www.example.com/oidc
 * ```
 */
export const OIDC_PREFIX = '/oidc';
const PATH = /^\/oidc\/(\.well-known\/openid-configuration|jwks|authorize|token|userinfo|revoke)$/;

function random(prefix: string): string {
  return `${prefix}${randomBytes(24).toString('base64url')}`;
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'no-store', ...extra } });
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/**
 * The OpenID Connect provider of the mock: answers its own paths below /oidc.
 *
 * @example
 * ```ts
 * import { createMockServer } from '@exponentialcms/mock';
 *
 * const mock = createMockServer({ oidc: { clients: [{ clientId: 'my-app', redirectUris: ['http://localhost:3000/callback'] }], users: [{ login: 'ada', password: 'test-password', sub: 'user-1' }] } });
 * const discovery = await mock.fetch('https://www.example.com/oidc/.well-known/openid-configuration');
 * mock.oidc?.faultNextIdToken('signature');
 * ```
 */
export class MockOidcProvider {
  /** The kid of the provider's signing key, as the JWKS publishes it. */
  readonly kid = `mock-${randomBytes(6).toString('hex')}`;
  private readonly privateKey: KeyObject;
  private readonly publicJwk: Record<string, unknown>;
  /** A key the JWKS never publishes: an id_token signed with it has a bad signature. */
  private readonly strangerKey: KeyObject;
  private readonly codes = new Map<string, PendingCode>();
  private readonly accessTokens = new Map<string, { user: MockOidcUser; expiresAt: number }>();
  private readonly faults: MockIdTokenFault[] = [];
  /** The id_tokens given out, newest last (for assertions). */
  readonly issued: { idToken: string; clientId: string; sub: string; fault: MockIdTokenFault | undefined }[] = [];

  constructor(
    private readonly options: MockOidcOptions,
    private readonly now: () => Date,
  ) {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.privateKey = pair.privateKey;
    this.publicJwk = { ...(pair.publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: this.kid, alg: 'RS256', use: 'sig' };
    this.strangerKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  }

  /** Whether a path is one of the provider's. */
  static handles(path: string): boolean {
    return PATH.test(path);
  }

  /** Makes the next id_token wrong in one way (one per call, used in order). */
  faultNextIdToken(fault: MockIdTokenFault): void {
    this.faults.push(fault);
  }

  /** Forgets every code, token and pending fault (reset()). */
  clear(): void {
    this.codes.clear();
    this.accessTokens.clear();
    this.faults.length = 0;
    this.issued.length = 0;
  }

  async handle(request: Request, path: string): Promise<Response> {
    const issuer = `${new URL(request.url).origin}${OIDC_PREFIX}`;
    const name = PATH.exec(path)?.[1];
    switch (name) {
      case '.well-known/openid-configuration':
        return json(200, this.discovery(issuer), { 'Cache-Control': 'public, max-age=3600' });
      case 'jwks':
        return json(200, { keys: [this.publicJwk] }, { 'Cache-Control': 'public, max-age=3600' });
      case 'authorize': {
        if (request.method === 'GET') return this.authorize(new URL(request.url).searchParams, undefined);
        if (request.method !== 'POST') return json(405, { error: 'invalid_request' });
        const form = await request.formData().catch(() => new FormData());
        const params = new URLSearchParams();
        for (const [key, value] of form) if (typeof value === 'string') params.append(key, value);
        return this.authorize(params, params);
      }
      case 'token':
        if (request.method !== 'POST') return json(405, { error: 'invalid_request' });
        return this.token(issuer, await request.formData().catch(() => new FormData()), request.headers.get('authorization'));
      case 'userinfo':
        return this.userinfo(request.headers.get('authorization'));
      case 'revoke': {
        if (request.method !== 'POST') return json(405, { error: 'invalid_request' });
        const form = await request.formData().catch(() => new FormData());
        const token = form.get('token');
        if (typeof token === 'string') this.accessTokens.delete(token);
        return new Response(null, { status: 200, headers: { 'Cache-Control': 'no-store' } });
      }
      default:
        return json(404, { error: 'not_found' });
    }
  }

  private discovery(issuer: string): Record<string, unknown> {
    return {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      userinfo_endpoint: `${issuer}/userinfo`,
      revocation_endpoint: `${issuer}/revoke`,
      jwks_uri: `${issuer}/jwks`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['openid', 'profile', 'email'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
      claims_supported: ['sub', 'iss', 'aud', 'exp', 'iat', 'auth_time', 'nonce', 'email', 'name'],
    };
  }

  private authorize(params: URLSearchParams, posted: URLSearchParams | undefined): Response {
    const clientId = params.get('client_id') ?? '';
    const redirectUri = params.get('redirect_uri') ?? '';
    const client = this.options.clients.find((c) => c.clientId === clientId);
    // an unknown client or end point is never redirected to (RFC 6749 4.1.2.1)
    if (!client) return json(400, { error: 'invalid_client' });
    if (!client.redirectUris.includes(redirectUri)) return json(400, { error: 'invalid_request', error_description: 'redirect_uri is not registered' });
    const back = (query: Record<string, string>): Response => {
      const to = new URL(redirectUri);
      for (const [key, value] of Object.entries(query)) to.searchParams.set(key, value);
      const state = params.get('state');
      if (state !== null) to.searchParams.set('state', state);
      return new Response(null, { status: 302, headers: { Location: to.href, 'Cache-Control': 'no-store' } });
    };
    if (params.get('response_type') !== 'code') return back({ error: 'unsupported_response_type' });
    const scope = params.get('scope') ?? '';
    if (!scope.split(/\s+/).includes('openid')) return back({ error: 'invalid_scope', error_description: 'openid is required' });
    const challenge = params.get('code_challenge') ?? undefined;
    if (challenge !== undefined && (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge))) {
      return back({ error: 'invalid_request', error_description: 'PKCE with S256 only' });
    }
    if (!challenge && !client.clientSecret) return back({ error: 'invalid_request', error_description: 'a public client needs PKCE' });
    let failed = false;
    if (posted) {
      const user = this.options.users.find((u) => u.login === (posted.get('login') ?? ''));
      if (user && same(user.password, posted.get('password') ?? '')) {
        const code = random('oidccode_');
        this.codes.set(code, {
          clientId,
          redirectUri,
          challenge,
          nonce: params.get('nonce') ?? undefined,
          scope,
          user,
          expiresAt: this.now().getTime() + (this.options.codeSeconds ?? 60) * 1000,
        });
        return back({ code });
      }
      failed = true;
    }
    const hidden = [...params]
      .filter(([key]) => key !== 'login' && key !== 'password')
      .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
      .join('\n');
    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Sign in with the provider</title></head><body>
<h1>Sign in with the provider</h1>
${failed ? '<p role="alert">The login or the password is wrong.</p>\n' : ''}<form method="post">
${hidden}
<label>Login <input name="login" autocomplete="username"></label>
<label>Password <input name="password" type="password" autocomplete="current-password"></label>
<button type="submit">Sign in</button>
</form>
</body></html>
`;
    return new Response(html, {
      status: failed ? 401 : 200,
      headers: { 'Content-Type': 'text/html; charset=UTF-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' },
    });
  }

  private token(issuer: string, form: FormData, authorization: string | null): Response {
    const field = (key: string): string => {
      const value = form.get(key);
      return typeof value === 'string' ? value : '';
    };
    let clientId = field('client_id');
    let secret = field('client_secret');
    const basic = authorization ? /^Basic\s+(.+)$/i.exec(authorization.trim())?.[1] : undefined;
    if (basic) {
      const decoded = Buffer.from(basic, 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      if (colon > 0) {
        clientId = decodeURIComponent(decoded.slice(0, colon));
        secret = decodeURIComponent(decoded.slice(colon + 1));
      }
    }
    const client = this.options.clients.find((c) => c.clientId === clientId);
    if (!client || (client.clientSecret !== undefined && !same(client.clientSecret, secret))) return json(401, { error: 'invalid_client' });
    if (field('grant_type') !== 'authorization_code') return json(400, { error: 'unsupported_grant_type' });
    const code = field('code');
    const pending = this.codes.get(code);
    // a code is used once, whatever the outcome
    this.codes.delete(code);
    if (!pending || pending.expiresAt < this.now().getTime() || pending.clientId !== clientId) return json(400, { error: 'invalid_grant' });
    if (pending.redirectUri !== field('redirect_uri')) return json(400, { error: 'invalid_grant', error_description: 'redirect_uri does not match' });
    if (pending.challenge !== undefined && createHash('sha256').update(field('code_verifier')).digest('base64url') !== pending.challenge) {
      return json(400, { error: 'invalid_grant', error_description: 'code_verifier does not match' });
    }
    const seconds = this.options.tokenSeconds ?? 300;
    const accessToken = random('oidcat_');
    this.accessTokens.set(accessToken, { user: pending.user, expiresAt: this.now().getTime() + seconds * 1000 });
    const fault = this.faults.shift();
    const idToken = this.idToken(issuer, clientId, pending, seconds, fault);
    this.issued.push({ idToken, clientId, sub: pending.user.sub, fault });
    return json(200, { access_token: accessToken, token_type: 'Bearer', expires_in: seconds, id_token: idToken, scope: pending.scope }, { Pragma: 'no-cache' });
  }

  private idToken(issuer: string, clientId: string, pending: PendingCode, seconds: number, fault: MockIdTokenFault | undefined): string {
    const now = Math.floor(this.now().getTime() / 1000);
    const scopes = pending.scope.split(/\s+/);
    const claims: Record<string, unknown> = {
      iss: fault === 'issuer' ? `${issuer}-elsewhere` : issuer,
      sub: pending.user.sub,
      aud: fault === 'audience' ? `${clientId}-other` : clientId,
      iat: fault === 'expired' ? now - 2 * seconds - 3600 : now,
      exp: fault === 'expired' ? now - seconds - 3600 : now + seconds,
      auth_time: now,
    };
    if (pending.nonce !== undefined || fault === 'nonce') claims['nonce'] = fault === 'nonce' ? random('nonce_') : pending.nonce;
    if (scopes.includes('email') && pending.user.email) claims['email'] = pending.user.email;
    if (scopes.includes('profile') && pending.user.name) claims['name'] = pending.user.name;
    const input = `${b64({ alg: 'RS256', typ: 'JWT', kid: this.kid })}.${b64(claims)}`;
    const signature = createSign('RSA-SHA256').update(input).sign(fault === 'signature' ? this.strangerKey : this.privateKey);
    return `${input}.${signature.toString('base64url')}`;
  }

  private userinfo(authorization: string | null): Response {
    const token = authorization ? /^Bearer\s+(\S+)$/i.exec(authorization.trim())?.[1] : undefined;
    const grant = token ? this.accessTokens.get(token) : undefined;
    if (!grant || grant.expiresAt < this.now().getTime()) return json(401, { error: 'invalid_token' }, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
    const { sub, email, name } = grant.user;
    return json(200, { sub, ...(email ? { email } : {}), ...(name ? { name } : {}) });
  }
}
