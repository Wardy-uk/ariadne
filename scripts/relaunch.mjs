// restart-self's second half, run by the app on a real node, detached, just before it quits:
//
//   node scripts/relaunch.mjs <the old app's pid> <the checkout> <log file>
//
// It waits until the old app's process has exited, so the new app doesn't lose the single-instance lock to it, then
// starts the app again from the checkout with `npm run app` (a build, then the app), detached. Its output, and the
// build's, go to the log file. If the old app doesn't exit within two minutes, it starts nothing and says so there.

import { spawn } from 'node:child_process';
import { appendFileSync, openSync } from 'node:fs';

const [pidText, checkout, logFile] = process.argv.slice(2);
const pid = Number(pidText);
const say = (text) => {
  if (logFile) appendFileSync(logFile, `${new Date().toISOString()}  ${text}\n`);
};

if (!Number.isInteger(pid) || pid <= 0 || !checkout) {
  say(`usage: relaunch.mjs <pid> <checkout> <log file>; got ${process.argv.slice(2).join(' ')}`);
  process.exit(2);
}

/** Whether the process is still there: signal 0 only checks. EPERM means it is there but not ours to signal. */
function alive(p) {
  try {
    process.kill(p, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

const end = Date.now() + 120_000;
while (alive(pid)) {
  if (Date.now() > end) {
    say(`the old app (pid ${pid}) is still running after two minutes: not starting another. Start ARIADNE by hand.`);
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, 500));
}
// The lock and the control port go with the process, but give its helpers a moment to go too.
await new Promise((r) => setTimeout(r, 1000));

say(`the old app (pid ${pid}) has exited: npm run app in ${checkout}`);
const out = logFile ? openSync(logFile, 'a') : 'ignore';
// npm is a .cmd on Windows, so it runs through cmd. The line is the app's own, with nothing from a job in it.
const [file, args] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', '"npm run app"']] : ['npm', ['run', 'app']];
const child = spawn(file, args, { cwd: checkout, detached: true, stdio: ['ignore', out, out], windowsHide: true, windowsVerbatimArguments: true });
child.on('error', (err) => say(`couldn't start npm run app: ${err.message}`));
child.unref();
