/**
 * The error codes of Exponential's GraphQL API (`extensions.code`), exactly as the kernel names them, and the error a
 * resolver of the mock throws to answer one.
 */

/**
 * Every `extensions.code` the kernel answers; a code once released keeps its name and meaning.
 *
 * @example
 * ```ts
 * import { ERROR_CODES } from '@exponentialcms/mock';
 *
 * console.log(ERROR_CODES.includes('RATE_LIMITED')); // true
 * ```
 */
export const ERROR_CODES = [
  'PARSE',
  'VALIDATION',
  'BAD_USER_INPUT',
  'DEPTH_LIMIT',
  'COMPLEXITY_LIMIT',
  'INTROSPECTION_DISABLED',
  'DISABLED',
  'FORBIDDEN',
  'NOT_FOUND',
  'INTERNAL',
  'PERSISTED_QUERY_NOT_FOUND',
  'PERSISTED_QUERY_NOT_SUPPORTED',
  'PERSISTED_QUERY_REQUIRED',
  'RATE_LIMITED',
  'SUBSCRIPTION_LIMIT',
] as const;

/**
 * One of the `extensions.code` values of ERROR_CODES.
 *
 * @example
 * ```ts
 * import type { ErrorCode } from '@exponentialcms/mock';
 *
 * const code: ErrorCode = 'NOT_FOUND';
 * ```
 */
export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * An error with a code of the kernel, thrown by a resolver (yours too, in `resolvers`):
 *
 *   throw new MockApiError('BAD_USER_INPUT', 'node needs exactly one of id, remoteId, path and urlAlias.');
 *
 * @example
 * ```ts
 * import { createMockServer, MockApiError, type MockResolvers } from '@exponentialcms/mock';
 *
 * const resolvers: MockResolvers = {
 *   Query: { node: () => { throw new MockApiError('FORBIDDEN', 'Sign in to read this.'); } },
 * };
 * const mock = createMockServer({ resolvers }); // every node query now answers FORBIDDEN
 * ```
 */
export class MockApiError extends Error {
  readonly code: ErrorCode;
  /** More of `extensions` beside the code (fieldErrors, retryAfter, reason). */
  readonly extensions: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, extensions?: Record<string, unknown>) {
    super(message);
    this.name = 'MockApiError';
    this.code = code;
    this.extensions = extensions;
  }
}

/**
 * An error entry of an answer, as the kernel writes it (no `locations` or `path` where it has none).
 *
 * @example
 * ```ts
 * import type { ErrorEntry } from '@exponentialcms/mock';
 *
 * const answer = (await (await mock.fetch('https://www.example.com/api/graphql', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"query":"{ nope }"}' })).json()) as { errors?: ErrorEntry[] };
 * console.log(answer.errors?.[0]?.extensions.code); // VALIDATION
 * ```
 */
export interface ErrorEntry {
  message: string;
  locations?: { line: number; column: number }[];
  path?: (string | number)[];
  extensions: { code: string; requestId?: string; [key: string]: unknown };
}
