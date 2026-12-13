// CI's installer smoke check (.github/workflows/release.yml), on the installer it has just built:
//
//   node scripts/installer-smoke.mjs release/installer/ARIADNE-Setup-<version>.exe
//
// Installs it silently into a scratch folder, checks the app's files, its Start menu entry and start at login, runs an
// update over it, uninstalls silently (the data kept), then reinstalls and uninstalls with --delete-ariadne-data (the
// data deleted, never through a junction). The steps are installer-smoke-lib.mjs's. Only in CI: it refuses elsewhere.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runSmoke } from './installer-smoke-lib.mjs';

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

const installer = process.argv[2];
if (!installer || !existsSync(installer)) {
  console.error('usage: node scripts/installer-smoke.mjs <the built ARIADNE-Setup-<version>.exe>');
  process.exit(2);
}

function run(file, args, env) {
  return new Promise((done) => {
    const child = spawn(file, args, { stdio: 'inherit', env: { ...process.env, ...(env ?? {}) } });
    child.on('error', (err) => {
      console.error(`couldn't run ${file}: ${err.message}`);
      done(-1);
    });
    child.on('exit', (code) => done(code ?? -1));
  });
}

function runKey() {
  try {
    const out = execFileSync('reg', ['query', RUN_KEY, '/v', 'ARIADNE'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const line = out.split(/\r?\n/).find((l) => /\bARIADNE\b\s+REG_\w+/.test(l));
    return line ? line.replace(/^\s*ARIADNE\s+REG_\w+\s+/, '').trim() : null;
  } catch {
    return null;
  }
}

function deleteRunKey() {
  try {
    execFileSync('reg', ['delete', RUN_KEY, '/v', 'ARIADNE', '/f'], { stdio: 'ignore' });
  } catch {
    // Not there: nothing to delete.
  }
}

process.exit(
  await runSmoke(resolve(installer), {
    run,
    exists: existsSync,
    mkdir: (p) => mkdirSync(p, { recursive: true }),
    write: (p, text) => writeFileSync(p, text),
    read: (p) => readFileSync(p, 'utf8'),
    junction: (link, target) => symlinkSync(target, link, 'junction'),
    runKey,
    deleteRunKey,
    say: (line) => console.log(line),
    join,
    ci: process.env.CI === 'true',
    tmp: mkdtempSync(join(tmpdir(), 'ariadne-smoke-')),
    localAppData: process.env.LOCALAPPDATA ?? '',
    appData: process.env.APPDATA ?? '',
  }),
);
