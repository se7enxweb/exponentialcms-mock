/** The site most tests use, and small helpers around the mock's fetch. */
import { createClient, apiKey, bearerToken, type ExponentialClient } from '@exponentialcms/client';
import { createMockServer, mockSite, type MockServer, type MockServerOptions } from '../src/index.js';

export const BASE = 'https://www.example.com';
export const WRITE_KEY = 'expk_write_test';
export const READ_KEY = 'expk_read_test';

/**
 * Home (node 2) > News (60) > Hello (61, article), Second (62, article, published later), Hidden (63, hidden)
 *               > About (64, folder, with a German translation)
 *               > Harbour (65, image, remote id harbour)
 *               > Staff only (66, folder, section restricted)
 */
export function demoSite(): ReturnType<typeof mockSite> {
  return mockSite({ languages: ['eng-GB', 'ger-DE'] })
    .folder({ name: 'News', sortField: 'PUBLISHED', sortOrder: 'DESC' }, (news) =>
      news
        .article({ title: 'Hello world', intro: 'The first story of the site.', body: '<p>Body with <strong>markup</strong> and a <a href="https://example.org/">link</a>.</p>', image: 'harbour', remoteId: 'hello' })
        .article({ title: 'Second story', intro: 'Pasta and bread from the market.', body: 'Plain text body.\n\nSecond paragraph.' })
        .article({ title: 'Hidden story', hidden: true }),
    )
    .folder({ name: 'About', short_description: 'Who we are.', translations: { 'ger-DE': { name: 'Über uns' } } })
    .image({ name: 'Harbour', remoteId: 'harbour', caption: 'The harbour at dawn.', image: { fileName: 'harbour.jpg', width: 1600, height: 1200, alt: 'Boats in the harbour' } })
    .folder({ name: 'Staff only', sectionId: 6 });
}

export function demoMock(options: MockServerOptions = {}): MockServer {
  return createMockServer({
    site: demoSite(),
    siteaccesses: [
      { name: 'site', languages: ['eng-GB'], rootNodeId: 2 },
      { name: 'ger', languages: ['ger-DE', 'eng-GB'], rootNodeId: 2 },
      { name: 'news', languages: ['eng-GB'], rootNodeId: 60 },
    ],
    keys: [
      { key: WRITE_KEY, scopes: ['graphql:read', 'graphql:write'] },
      { key: READ_KEY, scopes: ['graphql:read'] },
      { key: 'expk_public', scopes: ['graphql:read'], public: true, userId: 10 },
      { key: 'expk_ger_only', scopes: ['graphql:read'], siteaccesses: ['ger'] },
      { key: 'expk_scope_read_only', scopes: ['read'] },
      { key: 'oauth-token-1', scopes: ['graphql:read', 'graphql:write'] },
    ],
    ...options,
  });
}

export function clientOf(mock: MockServer, options: { key?: string; siteaccess?: string } = {}): ExponentialClient {
  return createClient({
    url: BASE,
    fetch: mock.fetch,
    retry: { attempts: 3, baseDelayMs: 1, maxDelayMs: 50 },
    ...(options.key ? { auth: options.key.startsWith('expk_') ? apiKey(options.key) : bearerToken(options.key) } : {}),
    ...(options.siteaccess ? { siteaccess: options.siteaccess } : {}),
  });
}

/** One raw POST to the mock: status, headers and the parsed body. */
export async function post(mock: MockServer, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; headers: Headers; json: Record<string, unknown> }> {
  const response = await mock.fetch(`${BASE}/api/graphql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = text === '' ? {} : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    // a fault's text answer
  }
  return { status: response.status, headers: response.headers, json };
}

export function codes(json: Record<string, unknown>): string[] {
  const errors = json['errors'];
  return Array.isArray(errors) ? errors.map((e: { extensions?: { code?: string } }) => e.extensions?.code ?? '') : [];
}
