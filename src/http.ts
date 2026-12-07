/**
 * The mock over real HTTP (node:http), for end-to-end tests of an app that calls the API itself (a browser test, a
 * server started as a separate process):
 *
 *   const server = await startMockServer({ port: 0, site: mockSite().folder({ name: 'News' }) });
 *   // EXPONENTIAL_URL=server.url ... ; then:
 *   await server.close();
 */

import type { ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { MockServer, type MockServerOptions } from './server.js';

/**
 * The options of startMockServer: those of createMockServer, plus the port, the address to listen on (127.0.0.1 by
 * default) and a mock you made already.
 *
 * @example
 * ```ts
 * import { createMockServer, startMockServer, type StartMockServerOptions } from '@exponentialcms/mock';
 *
 * const options: StartMockServerOptions = { port: 4010, host: '127.0.0.1', mock: createMockServer() };
 * const server = await startMockServer(options);
 * await server.close();
 * ```
 */
export interface StartMockServerOptions extends MockServerOptions {
  /** The port (default 0: a free one). */
  port?: number;
  /** The address to listen on (default 127.0.0.1). */
  host?: string;
  /** A mock you made already (its options are used instead of the ones here). */
  mock?: MockServer;
}

/**
 * A mock listening over HTTP, as startMockServer answers it: its address, its port, the mock itself and `close()`.
 *
 * @example
 * ```ts
 * import { startMockServer, type RunningMockServer } from '@exponentialcms/mock';
 *
 * const server: RunningMockServer = await startMockServer();
 * console.log(server.url, server.port, server.mock.requests.length);
 * await server.close();
 * ```
 */
export interface RunningMockServer {
  /** The mock: requests, events, faults, reset(), webhooks. */
  mock: MockServer;
  /** http://127.0.0.1:<port>: the site address for createClient({ url }). */
  url: string;
  port: number;
  /** Stops listening and ends every open stream. */
  close(): Promise<void>;
}

/**
 * Starts the mock as an HTTP server on /api/graphql and /api/graphql/subscribe:
 *
 *   const server = await startMockServer({ port: 4010, site: mockSite().folder({ name: 'News' }) });
 *   const client = createClient({ url: server.url });
 *
 * @example
 * ```ts
 * import { exampleSite, startMockServer } from '@exponentialcms/mock';
 *
 * const server = await startMockServer({ port: 0, site: exampleSite() });
 * // give server.url to the app under test (EXPONENTIAL_URL=http://127.0.0.1:<port>)
 * const answer = await fetch(`${server.url}/api/graphql`, {
 *   method: 'POST',
 *   headers: { 'Content-Type': 'application/json' },
 *   body: JSON.stringify({ query: '{ __typename }' }),
 * });
 * console.log(answer.status); // 200
 * await server.close();
 * ```
 */
export async function startMockServer(options: StartMockServerOptions = {}): Promise<RunningMockServer> {
  const http = await import('node:http');
  const mock = options.mock ?? new MockServer(options);
  // the address requests are built on: always this server's own, never the Host header a client sends
  let origin = 'http://127.0.0.1';
  const plain = (res: ServerResponse, status: number, error: string, extra: Record<string, string> = {}): void => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { 'Content-Type': 'application/json; charset=UTF-8', ...extra });
    res.end(JSON.stringify({ error }));
  };
  const server = http.createServer((req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      plain(res, 405, 'method_not_allowed', { Allow: [...ALLOWED_METHODS].join(', ') });
      req.resume();
      return;
    }
    const target = req.url ?? '/';
    if (!target.startsWith('/') || target.startsWith('//')) {
      plain(res, 400, 'bad_request');
      req.resume();
      return;
    }
    const limit = mock.bodyLimit(String(req.headers['content-type'] ?? ''));
    const chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    req.on('data', (chunk: Buffer) => {
      if (refused) return;
      size += chunk.length;
      if (size > limit) {
        // too large: answer 413 and drop the connection instead of reading the rest
        refused = true;
        chunks.length = 0;
        res.writeHead(413, { 'Content-Type': 'application/json; charset=UTF-8', Connection: 'close' });
        res.end(JSON.stringify({ errors: [{ message: `The request body is larger than ${limit} bytes.`, extensions: { code: 'BAD_USER_INPUT' } }] }), () => req.destroy());
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => res.destroy());
    req.on('end', () => {
      if (refused) return;
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      let request: Request;
      try {
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (name === 'host' || value === undefined) continue;
          headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        }
        const body = method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks);
        request = new Request(`${origin}${target}`, { method, headers, ...(body ? { body } : {}), signal: controller.signal });
      } catch {
        plain(res, 400, 'bad_request');
        return;
      }
      mock
        .handle(request, { ...(req.socket.remoteAddress ? { address: req.socket.remoteAddress } : {}) })
        .then(async (response) => {
          const out: Record<string, string> = {};
          response.headers.forEach((value, name) => {
            out[name] = value;
          });
          res.writeHead(response.status, out);
          if (!response.body) {
            res.end();
            return;
          }
          const reader = response.body.getReader();
          res.on('close', () => {
            reader.cancel().catch(() => undefined);
          });
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            res.write(value);
          }
          res.end();
        })
        .catch(() => {
          // a network error of the faults, or the client left: drop the connection
          res.destroy();
        });
    });
  });
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const host = options.host ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : (options.port ?? 0);
  const url = `http://${urlHost(host)}:${port}`;
  origin = url;
  return {
    mock,
    url,
    port,
    close: async () => {
      mock.closeSubscriptions();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// PATCH, PUT and DELETE: the REST operations of the API contract (commerceBasketUpdate, commerceBasketRemove ...)
const ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** The host of a listening address in a URL: a wildcard becomes the loopback, an IPv6 address gets brackets. */
export function urlHost(host: string): string {
  if (host === '0.0.0.0' || host === '') return '127.0.0.1';
  if (host === '::' || host === '[::]') return '[::1]';
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}
