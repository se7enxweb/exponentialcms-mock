// Ambient names the documentation's code blocks may use without setting them up first (scripts/check-doc-blocks.mjs
// type-checks every block with this file). Each stands for something your own test has.
import type { ExponentialClient } from '@exponentialcms/client';
import type { MockServer } from '@exponentialcms/mock';

declare global {
  /** A mock of your test, as `createMockServer({ site })` makes it. */
  const mock: MockServer;
  /** A client of the mock, as `createClient({ url: 'https://www.example.com', fetch: mock.fetch })` makes it. */
  const client: ExponentialClient;
  /** The webhook route of your app under test (a Web Request in, a Response out). */
  function handleWebhook(request: Request): Promise<Response>;
}

export {};
