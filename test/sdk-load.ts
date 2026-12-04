/**
 * Loads an SDK package of the dev dependencies. A package installed from a Git commit has no build when it has no
 * `prepare` script (write and codegen at their pinned commits): its TypeScript sources are then transpiled into
 * build-test/sdk/<name> and loaded from there, so the tests run the code of that commit either way.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

export async function loadSdk<T>(name: 'write' | 'codegen'): Promise<T> {
  const root = resolve('node_modules/@exponentialcms', name);
  const built = join(root, 'dist/esm/index.js');
  if (existsSync(built)) {
    return (await import(pathToFileURL(built).href)) as T;
  }
  const out = resolve('build-test/sdk', name);
  await mkdir(out, { recursive: true });
  for (const file of await readdir(join(root, 'src'))) {
    if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
    const source = await readFile(join(root, 'src', file), 'utf8');
    const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 }, fileName: file }).outputText;
    await writeFile(join(out, file.replace(/\.ts$/, '.js')), js);
  }
  await writeFile(join(out, 'package.json'), '{ "type": "module" }\n');
  return (await import(pathToFileURL(join(out, 'index.js')).href)) as T;
}
