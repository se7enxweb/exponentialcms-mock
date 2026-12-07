// Writes src/default-schema.ts from schema/default.graphql, so the default schema needs no file read at run time.
// Run it after changing the schema; a test checks that the two are the same.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sdl = await readFile(resolve(root, 'schema/default.graphql'), 'utf8');
const doc = [
  '/**',
  ' * The default schema of the mock (schema/default.graphql, written by scripts/embed-schema.mjs): the root types, the',
  ' * interface Content, the value types of the core datatypes and the classes folder, article, image, user and',
  ' * feedback_form, as an Exponential site exports them.',
  ' *',
  ' * @example',
  ' * ```ts',
  " * import { createMockServer, DEFAULT_SCHEMA } from '@exponentialcms/mock';",
  ' *',
  ' * // the default schema with a root field of your own extension',
  " * const mock = createMockServer({ schema: `${DEFAULT_SCHEMA}\\nextend type Query { greeting: String }`, resolvers: { Query: { greeting: () => 'Hello' } } });",
  ' * ```',
  ' */',
].join('\n');
const out = `${doc}\nexport const DEFAULT_SCHEMA: string = ${JSON.stringify(sdl)};\n`;
await writeFile(resolve(root, 'src/default-schema.ts'), out);
console.log(`src/default-schema.ts: ${sdl.length} characters`);
