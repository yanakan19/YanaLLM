#!/usr/bin/env node
// Copies the Prism files code mode needs out of node_modules into
// public/vendor/prism, which is committed to the repo.
//
// Why vendored rather than a CDN: the deploy may sit behind an egress policy
// (and a CDN <script> is a third party executing in the user's browser). Why
// committed rather than served straight out of node_modules: the public/
// directory is the only thing express serves statically, and this keeps the
// runtime free of any node_modules layout assumption.
//
// Re-run with `npm run vendor:prism` after bumping the prismjs dependency.

import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'node_modules', 'prismjs');
const dest = path.join(root, 'public', 'vendor', 'prism');

// Core (markup/css/clike/javascript are built into prism.js) plus every
// grammar in server/codeMode.js's allowlist, and their Prism dependencies.
const COMPONENTS = [
  'c', 'cpp', 'csharp', 'java', 'go', 'rust', 'ruby', 'php', 'kotlin', 'swift',
  'python', 'bash', 'sql', 'json', 'yaml', 'typescript', 'jsx', 'tsx',
  'markup-templating', // php depends on it
];

await mkdir(path.join(dest, 'components'), { recursive: true });
await copyFile(path.join(src, 'prism.js'), path.join(dest, 'prism.js'));
await copyFile(path.join(src, 'themes', 'prism-okaidia.min.css'), path.join(dest, 'prism-theme.css'));
await copyFile(path.join(src, 'LICENSE'), path.join(dest, 'LICENSE'));

for (const name of COMPONENTS) {
  await copyFile(
    path.join(src, 'components', `prism-${name}.min.js`),
    path.join(dest, 'components', `prism-${name}.min.js`),
  );
}

const version = JSON.parse(await readFile(path.join(src, 'package.json'), 'utf8')).version;
await writeFile(
  path.join(dest, 'VENDORED.md'),
  `Prism ${version}, vendored from the \`prismjs\` npm package by scripts/vendor-prism.mjs.\n` +
    `Do not edit by hand — re-run \`npm run vendor:prism\`.\n\nComponents: ${COMPONENTS.join(', ')}\n`,
);

console.log(`vendored prism ${version} -> public/vendor/prism (${COMPONENTS.length} components)`);
