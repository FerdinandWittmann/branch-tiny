#!/usr/bin/env node
// Copy the bundled authoring tools; no dependency installation or Google calls.
import { cp, lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) throw new Error('Node 22.13+ is required.');
const [target, ...extra] = process.argv.slice(2);
if (target === '--help' && !extra.length) {
  console.log('Usage: node init-runtime.mjs EMPTY_DIRECTORY');
  process.exit(0);
}
if (!target || extra.length) throw new Error('Usage: node init-runtime.mjs EMPTY_DIRECTORY');
const source = await realpath(fileURLToPath(new URL('../assets/runtime/', import.meta.url)));
const skill = await realpath(path.resolve(source, '../..'));
const destination = path.resolve(target);
try {
  const stat = await lstat(destination);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Choose a real, empty directory.');
  if ((await readdir(destination)).length) throw new Error('The destination is not empty; nothing has been replaced.');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
// Inspect the bundled tree before copying. Do not propagate links or dependencies
// accidentally installed into the asset directory by a previous user.
const topLevel = new Set(['AGENTS.md', '.gitignore', 'package.json', 'package-lock.json', 'tsconfig.json', 'docs', 'packages', 'templates', 'tests']);
const skip = name => name === 'node_modules' || name === '.branch' || name === '.skill' || name === '.pocket' || name === '.git' || name === '.DS_Store' || name === '.env' || name.startsWith('.env.');
async function inspect(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (skip(item.name)) continue;
    if (item.isSymbolicLink()) throw new Error(`Bundled symlinks are not supported: ${item.name}`);
    if (item.isDirectory()) await inspect(path.join(directory, item.name));
    else if (!item.isFile()) throw new Error(`Unsupported bundled file: ${item.name}`);
  }
}
await inspect(source);
await mkdir(destination, { recursive: true });
const actual = await realpath(destination);
const relative = path.relative(skill, actual);
if (relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
  throw new Error('Create the runtime outside the installed skill folder.');
}
for (const name of await readdir(source)) {
  if (!topLevel.has(name)) continue;
  await cp(path.join(source, name), path.join(actual, name), {
    recursive: true, force: false, errorOnExist: true,
    filter: entry => !skip(path.basename(entry)),
  });
}
console.log(JSON.stringify({ runtime: actual, next: ['Run npm ci in this directory.', 'Run npm run check.', 'Use npm run branch -- create APP_DIRECTORY --name "App title" --local.'], googleContacted: false }, null, 2));
