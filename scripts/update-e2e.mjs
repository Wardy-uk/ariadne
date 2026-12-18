// CI's update check (.github/workflows/release.yml's update-from-previous job), once a release is published:
//
//   node scripts/update-e2e.mjs <tag> <OWNER/REPO> [<a built dist/app/update-cli.mjs>]
//
// Installs the previous published release, runs the app's real update check against this repo, and checks the new
// version installs. gh signs in from the environment the workflow gives it; this script reads no token. The steps are
// update-e2e-lib.mjs's. Only in CI: it refuses elsewhere.

import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { runUpdateE2e } from './update-e2e-lib.mjs';

const [tag, repo, builtCli] = process.argv.slice(2);
if (!tag || !repo) {
  console.error('usage: node scripts/update-e2e.mjs <tag> <OWNER/REPO> [<a built update-cli.mjs>]');
  process.exit(2);
}

/** Runs a program, echoing its output as it goes and keeping stdout for the caller. */
function run(file, args, env) {
  return new Promise((done) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...(env ?? {}) } });
    let stdout = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
      process.stdout.write(d);
    });
    child.on('error', (err) => {
      console.error(`couldn't run ${file}: ${err.message}`);
      done({ code: -1, stdout });
    });
    child.on('close', (code) => done({ code: code ?? -1, stdout }));
  });
}

process.exit(
  await runUpdateE2e(tag, repo, {
    run,
    exists: existsSync,
    mkdir: (p) => mkdirSync(p, { recursive: true }),
    write: (p, text) => writeFileSync(p, text),
    read: (p) => readFileSync(p, 'utf8'),
    copy: (from, to) => {
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
    },
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    say: (line) => console.log(line),
    join,
    ci: process.env.CI === 'true',
    tmp: mkdtempSync(join(process.env.RUNNER_TEMP ?? tmpdir(), 'ariadne-update-')),
    localAppData: process.env.LOCALAPPDATA ?? '',
    appData: process.env.APPDATA ?? '',
    fallbackCli: builtCli ? resolve(builtCli) : null,
  }),
);
