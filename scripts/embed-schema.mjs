// Writes src/default-schema.ts from schema/default.graphql, so the default schema needs no file read at run time.
// Run it after changing the schema; a test checks that the two are the same.
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sdl = await readFile(resolve(root, 'schema/default.graphql'), 'utf8');
const out = `/** The default schema of the mock (schema/default.graphql, written by scripts/embed-schema.mjs). */\nexport const DEFAULT_SCHEMA: string = ${JSON.stringify(sdl)};\n`;
await writeFile(resolve(root, 'src/default-schema.ts'), out);
console.log(`src/default-schema.ts: ${sdl.length} characters`);
