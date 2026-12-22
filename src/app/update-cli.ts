// The real update check, run from inside an installed copy with no window (CI's update-from-previous job, and anyone
// proving an install by hand):
//
//   ELECTRON_RUN_AS_NODE=1 <install>\ARIADNE.exe <install>\resources\app\dist\app\update-cli.mjs <dataDir> [--install]
//
// It builds the same AppUpdater the app does, with the real exec, the running version read from the install's own
// package.json, and the given data folder; runs the check, then startup's decision (`atStart`), and prints one JSON
// line: { version, state, staged, decided }. With --install and a decision to install it then does what main.ts does at
// startup: records the attempt and starts the install helper, which waits for this process to end (it ends at once) and
// runs the installer silently as an update. Exit code: 0, or 1 when the check failed or --install had nothing to install.
//
// No electron here, and no token: gh uses whatever sign-in its environment gives it.

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppUpdater, installHelperArgs, installHelperEnv, updateLogFile } from '../runner/appupdate.js';
import { exec } from '../runner/exec.js';

const args = process.argv.slice(2);
const install = args.includes('--install');
const dataDir = args.find((a) => !a.startsWith('--'));
if (!dataDir) {
  console.error('usage: update-cli.mjs <data folder> [--install]');
  process.exit(2);
}

// <install>/resources/app/dist/app/update-cli.mjs: the install's package.json is two folders up.
const pkgFile = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
const version = (JSON.parse(readFileSync(pkgFile, 'utf8')) as { version: string }).version;

const updater = new AppUpdater({ exec, dataDir, version });
const state = await updater.check();
const decided = updater.atStart();
console.log(JSON.stringify({ version, state, staged: updater.staged(), decided }));
process.exitCode = state.kind === 'failed' ? 1 : 0;

if (install) {
  if (decided.act !== 'install') {
    console.error(`nothing to install (startup's decision is "${decided.act}")`);
    process.exitCode = 1;
  } else {
    updater.recordAttempt(decided.staged);
    mkdirSync(join(dataDir, 'logs'), { recursive: true });
    const env = installHelperEnv(process.env, { pid: process.pid, installer: decided.staged.file, log: updateLogFile(dataDir), appExe: process.execPath });
    const child = spawn('powershell.exe', installHelperArgs(), { env, detached: true, stdio: 'ignore', windowsHide: true });
    await new Promise<void>((resolve) => {
      child.once('error', (err) => {
        console.error(`couldn't start the install helper: ${err.message}`);
        updater.forgetAttempt();
        process.exitCode = 1;
        resolve();
      });
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
  }
}
