/**
 * The mock over real HTTP (node:http), for end-to-end tests of an app that calls the API itself (a browser test, a
 * server started as a separate process):
 *
 *   const server = await startMockServer({ port: 0, site: mockSite().folder({ name: 'News' }) });
 *   // EXPONENTIAL_URL=server.url ... ; then:
 *   await server.close();
 */

import type { Socket } from 'node:net';
import { MockServer, type MockServerOptions } from './server.js';

export interface StartMockServerOptions extends MockServerOptions {
  /** The port (default 0: a free one). */
  port?: number;
  /** The address to listen on (default 127.0.0.1). */
  host?: string;
  /** A mock you made already (its options are used instead of the ones here). */
  mock?: MockServer;
}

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
 */
export async function startMockServer(options: StartMockServerOptions = {}): Promise<RunningMockServer> {
  const http = await import('node:http');
  const mock = options.mock ?? new MockServer(options);
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value);
        else if (Array.isArray(value)) headers.set(name, value.join(', '));
      }
      const method = req.method ?? 'GET';
      const body = method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks);
      const request = new Request(`http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`, { method, headers, ...(body ? { body } : {}), signal: controller.signal });
      mock
        .handle(request)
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
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : (options.port ?? 0);
  return {
    mock,
    url: `http://${options.host ?? '127.0.0.1'}:${port}`,
    port,
    close: async () => {
      mock.closeSubscriptions();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
