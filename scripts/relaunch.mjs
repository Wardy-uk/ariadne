// restart-self's second half, run by the app on a real node, detached, just before it quits:
//
//   node scripts/relaunch.mjs <the old app's pid> <the checkout> <log file>
//
// It waits until the old app's process has exited, so the new app doesn't lose the single-instance lock to it, then
// starts the app again from the checkout with `npm run app` (a build, then the app), hidden: no window, so nothing
// on screen can close or Ctrl+C it. It stays running as the app's parent until the app ends (a child that isn't
// detached dies with its parent), writing the build's and the app's output to the log file, then the exit code. If
// the old app doesn't exit within two minutes, it starts nothing and says so there. The why is in relaunch-lib.mjs.

import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { runRelaunch } from './relaunch-lib.mjs';

const argv = process.argv.slice(2);
const logFile = argv[2];

/** Whether the process is still there: signal 0 only checks. EPERM means it is there but not ours to signal. */
function alive(p) {
  try {
    process.kill(p, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// Every log write is synchronous, so exiting at once loses nothing.
process.exit(await runRelaunch(argv, {
  spawn,
  alive,
  append: (text) => {
    if (logFile) appendFileSync(logFile, text);
  },
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  platform: process.platform,
  pid: process.pid,
}));
