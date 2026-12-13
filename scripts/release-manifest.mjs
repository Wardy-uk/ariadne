// Writes a release's manifest beside its installer: ARIADNE-release.json, `{ version, file, sha512 }` (sha512 in hex).
// An installed ARIADNE downloads it with the installer (through the engineer's own gh) and stages the installer only
// if its SHA-512 matches (src/runner/appupdate.ts). Run by `npm run dist`, so CI's release carries it.
//
//   node scripts/release-manifest.mjs [<folder> [<version>]]
//
// The folder defaults to release/installer, the version to package.json's.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir = join('release', 'installer'), version = JSON.parse(readFileSync('package.json', 'utf8')).version] = process.argv.slice(2);
const file = `ARIADNE-Setup-${version}.exe`;
const path = join(dir, file);
if (!existsSync(path)) {
  console.error(`release-manifest: ${path} isn't there: build the installer first (npm run dist).`);
  process.exit(1);
}
const sha512 = createHash('sha512').update(readFileSync(path)).digest('hex');
writeFileSync(join(dir, 'ARIADNE-release.json'), `${JSON.stringify({ version, file, sha512 }, null, 2)}\n`);
console.log(`release-manifest: ${file} ${sha512.slice(0, 16)}…`);
