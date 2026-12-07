/**
 * The OAuth 2 authorization server of Exponential 6.0.15, as far as an app signing its users in needs it: the
 * authorization view (`/oauth/authorize`, also below a siteaccess: `/site/oauth/authorize`) with a login form, and the
 * token endpoint (`POST /api/auth/v1/oauth/token`) with the `authorization_code` grant (PKCE S256) and the
 * `refresh_token` grant with rotating refresh tokens. Like the kernel it answers no `token_type` and plain-text errors.
 * A token it gives out is accepted by the GraphQL endpoint as an OAuth token of the signed-in user.
 *
 * Social sign-in (option `social`): `/user2fa/oauth/<provider>?RedirectURI=<path>` (also below a siteaccess), the page
 * of sevenx_authentication_2fa, signs the provider's user in to a site session (an HttpOnly cookie) and redirects to
 * the path; the authorization view then answers with a code without its form, as the site does for a signed-in user.
 *
 * Not modeled: two-step sign-in, passkeys and consent (the site's web form does them; a test signs in with login and
 * password), the provider's own pages, id tokens, revocation (kernel pieces that 6.0.15 does not offer).
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { MockKey } from './types.js';

/**
 * An application registered with the site (Setup, oAuth admin).
 *
 * @example
 * ```ts
 * import type { MockOAuthClient } from '@exponentialcms/mock';
 *
 * const app: MockOAuthClient = { clientId: 'my-app', redirectUris: ['http://localhost:3000/callback'] };
 * ```
 */
export interface MockOAuthClient {
  clientId: string;
  /** A confidential client's secret (a BFF); without one the client is public (PKCE only). */
  clientSecret?: string;
  /** The end points registered for the client: a redirect_uri must be exactly one of them. */
  redirectUris: string[];
}

/**
 * A user who can sign in on the mock's login form.
 *
 * @example
 * ```ts
 * import type { MockOAuthUser } from '@exponentialcms/mock';
 *
 * const editor: MockOAuthUser = { login: 'editor', password: 'test-password', userId: 14 };
 * ```
 */
export interface MockOAuthUser {
  login: string;
  password: string;
  /** The id of a user of the site (default 14, the administrator). */
  userId?: number;
}

/**
 * The authorization server of the mock (option `oauth` of createMockServer).
 *
 * @example
 * ```ts
 * import { createMockServer, type MockOAuthOptions } from '@exponentialcms/mock';
 *
 * const oauth: MockOAuthOptions = {
 *   clients: [{ clientId: 'my-app', redirectUris: ['http://localhost:3000/callback'] }],
 *   users: [{ login: 'editor', password: 'test-password' }],
 *   social: { google: 'editor' },
 * };
 * const mock = createMockServer({ oauth });
 * ```
 */
export interface MockOAuthOptions {
  clients: MockOAuthClient[];
  users: MockOAuthUser[];
  /** The scopes of the tokens it gives out, for the GraphQL endpoint (default graphql:read and graphql:write). */
  scopes?: string[];
  /** How long an access token lives, in seconds (default 3600). The mock answers expires_in; it does not expire it. */
  accessTokenSeconds?: number;
  /** How long a code may wait for its exchange, in seconds (default 60, single use). */
  codeSeconds?: number;
  /**
   * The social providers the site has switched on, by key (`google`), each with the login of the user (of `users`)
   * whose sign-in it stands for. `/user2fa/oauth/<key>` signs that user in; an unknown key answers 404.
   */
  social?: Record<string, string>;
}

interface PendingCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  userId: number;
  expiresAt: number;
}

interface Grant {
  clientId: string;
  userId: number;
}

const AUTHORIZE = /^(?:\/[A-Za-z0-9_-]+)?\/oauth\/authorize$/;
const SOCIAL = /^(\/[A-Za-z0-9_-]+)?\/user2fa\/oauth\/([^/]+)$/;
const SESSION_COOKIE = 'mock_site_session';
const TOKEN = '/api/auth/v1/oauth/token';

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

function text(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=UTF-8', 'Cache-Control': 'no-store' } });
}

/**
 * The authorization server: answers its own paths, `undefined` for every other one.
 *
 * @example
 * ```ts
 * import { createMockServer } from '@exponentialcms/mock';
 *
 * const mock = createMockServer({ oauth: { clients: [{ clientId: 'my-app', redirectUris: ['http://localhost:3000/callback'] }], users: [{ login: 'editor', password: 'test-password' }] } });
 * const form = await mock.fetch('https://www.example.com/oauth/authorize?client_id=my-app&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fcallback&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256');
 * console.log(form.status); // 200, the login form
 * ```
 */
export class MockOAuthServer {
  private readonly codes = new Map<string, PendingCode>();
  private readonly refreshTokens = new Map<string, Grant>();
  /** The site sessions of social sign-ins: cookie value -> user id. */
  private readonly sessions = new Map<string, number>();

  constructor(
    private readonly options: MockOAuthOptions,
    private readonly addKey: (key: MockKey) => void,
    private readonly now: () => Date,
  ) {}

  /** Whether a path is one of the authorization server's. */
  static handles(path: string): boolean {
    return AUTHORIZE.test(path) || path === TOKEN || SOCIAL.test(path);
  }

  /** Forgets every code and refresh token (reset()). */
  clear(): void {
    this.codes.clear();
    this.refreshTokens.clear();
    this.sessions.clear();
  }

  async handle(request: Request, path: string): Promise<Response> {
    if (path === TOKEN) {
      if (request.method !== 'POST') return text(405, 'invalid_request: POST only');
      return this.token(await request.formData().catch(() => new FormData()), request.headers.get('authorization'));
    }
    const social = SOCIAL.exec(path);
    if (social) return request.method === 'GET' ? this.social(social[1] ?? '', decodeURIComponent(social[2] ?? ''), new URL(request.url)) : text(405, 'GET only');
    if (request.method === 'GET') return this.authorize(new URL(request.url).searchParams, undefined, this.sessionUser(request));
    if (request.method === 'POST') {
      const form = await request.formData().catch(() => new FormData());
      const params = new URLSearchParams();
      for (const [name, value] of form) if (typeof value === 'string') params.append(name, value);
      return this.authorize(params, params, undefined);
    }
    return text(405, 'invalid_request: GET or POST');
  }

  /** The user of the request's site session (a social sign-in), if any. */
  private sessionUser(request: Request): number | undefined {
    for (const part of (request.headers.get('cookie') ?? '').split(';')) {
      const [name, ...value] = part.trim().split('=');
      if (name === SESSION_COOKIE) return this.sessions.get(value.join('='));
    }
    return undefined;
  }

  /** The social sign-in page: signs the provider's user in to a site session and goes on to RedirectURI (a path). */
  private social(prefix: string, provider: string, url: URL): Response {
    const login = this.options.social?.[provider];
    const user = login === undefined ? undefined : this.options.users.find((u) => u.login === login);
    if (!user) return text(404, `The social provider ${provider} is not switched on.`);
    const target = url.searchParams.get('RedirectURI') ?? '/';
    // a path of the site only, as the kernel's safe redirect does
    if (!/^\/(?![/\\])/.test(target)) return text(400, 'RedirectURI must be a path of the site');
    const session = random('mocksess_');
    this.sessions.set(session, user.userId ?? 14);
    return new Response(null, {
      status: 302,
      headers: {
        Location: `${url.origin}${prefix}${target}`,
        'Set-Cookie': `${SESSION_COOKIE}=${session}; Path=/; HttpOnly; SameSite=Lax`,
        'Cache-Control': 'no-store',
      },
    });
  }

  /** The authorization view: the login form (GET), or the sign-in and the redirect with a code (POST). */
  private authorize(params: URLSearchParams, posted: URLSearchParams | undefined, sessionUserId: number | undefined): Response {
    const clientId = params.get('client_id') ?? '';
    const redirectUri = params.get('redirect_uri') ?? '';
    const client = this.options.clients.find((c) => c.clientId === clientId);
    // an unknown client or end point is never redirected to (RFC 6749 4.1.2.1)
    if (!client) return text(400, 'invalid_client: unknown client_id');
    if (!client.redirectUris.includes(redirectUri)) return text(400, 'invalid_request: redirect_uri is not registered for the client');
    const back = (query: Record<string, string>): Response => {
      const to = new URL(redirectUri);
      for (const [name, value] of Object.entries(query)) to.searchParams.set(name, value);
      const state = params.get('state');
      if (state !== null) to.searchParams.set('state', state);
      return new Response(null, { status: 302, headers: { Location: to.href, 'Cache-Control': 'no-store' } });
    };
    if (params.get('response_type') !== 'code') return back({ error: 'unsupported_response_type' });
    const challenge = params.get('code_challenge') ?? '';
    if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return back({ error: 'invalid_request', error_description: 'PKCE with S256 is required' });
    }
    const issueCode = (userId: number): Response => {
      const code = random('mockcode_');
      this.codes.set(code, { clientId, redirectUri, challenge, userId, expiresAt: this.now().getTime() + (this.options.codeSeconds ?? 60) * 1000 });
      return back({ code });
    };
    // signed in to the site already (a social sign-in): no form
    if (sessionUserId !== undefined && !posted) return issueCode(sessionUserId);
    let failed = false;
    if (posted) {
      const user = this.options.users.find((u) => u.login === (posted.get('login') ?? ''));
      if (user && same(user.password, posted.get('password') ?? '')) return issueCode(user.userId ?? 14);
      failed = true;
    }
    const hidden = [...params]
      .filter(([name]) => name !== 'login' && name !== 'password')
      .map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`)
      .join('\n');
    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Sign in</title></head><body>
<h1>Sign in</h1>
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

  /** The token endpoint: authorization_code (PKCE S256) and refresh_token (rotated). */
  private token(form: FormData, authorization: string | null): Response {
    const field = (name: string): string => {
      const value = form.get(name);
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
    const grantType = field('grant_type');
    if (!grantType || !clientId) return text(400, 'Missing grant_type, client_id parameters.');
    const client = this.options.clients.find((c) => c.clientId === clientId);
    if (!client || (client.clientSecret !== undefined && !same(client.clientSecret, secret))) {
      return text(401, 'invalid_client: the client is unknown or its secret is wrong');
    }
    if (grantType === 'authorization_code') {
      const code = field('code');
      const pending = this.codes.get(code);
      // a code is used once, whatever the outcome
      this.codes.delete(code);
      if (!pending || pending.expiresAt < this.now().getTime() || pending.clientId !== clientId) {
        return text(400, 'invalid_grant: the code is unknown, used or expired');
      }
      if (pending.redirectUri !== field('redirect_uri')) return text(400, 'invalid_grant: redirect_uri does not match');
      const verifier = field('code_verifier');
      if (createHash('sha256').update(verifier).digest('base64url') !== pending.challenge) {
        return text(400, 'invalid_grant: code_verifier does not match');
      }
      return this.issue({ clientId, userId: pending.userId });
    }
    if (grantType === 'refresh_token') {
      const old = field('refresh_token');
      const grant = this.refreshTokens.get(old);
      if (!grant || grant.clientId !== clientId) return text(400, 'Specified refresh-token does not exist.');
      this.refreshTokens.delete(old);
      return this.issue(grant);
    }
    return text(400, 'unsupported_grant_type');
  }

  private issue(grant: Grant): Response {
    const accessToken = random('mockat_');
    const refreshToken = random('mockrt_');
    this.refreshTokens.set(refreshToken, grant);
    this.addKey({ key: accessToken, scopes: [...(this.options.scopes ?? ['graphql:read', 'graphql:write'])], userId: grant.userId });
    // like the kernel: no token_type
    const body = { access_token: accessToken, expires_in: this.options.accessTokenSeconds ?? 3600, refresh_token: refreshToken };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'Cache-Control': 'no-store', Pragma: 'no-cache' },
    });
  }
}
