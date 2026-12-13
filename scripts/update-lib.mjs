// npm run update's logic, with git, the control call, the wait, setup and the start passed in, so tests can run it
// with fakes. update.mjs wires in the real ones.

import { join } from 'node:path';

const MAX_LISTED = 10;
export const QUIT_WAIT_MS = 120_000;

/** The paths in `git status --porcelain` output ("XY path" per line); an empty list when it is clean. */
export function changedFiles(porcelain) {
  return String(porcelain || '')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => line.slice(3));
}

function listOf(files) {
  const shown = files.slice(0, MAX_LISTED).join(', ');
  return files.length > MAX_LISTED ? `${shown} and ${files.length - MAX_LISTED} more` : shown;
}

/**
 * Whether ARIADNE (the app or the dev host) is running, asking it to quit if so, through its control endpoint:
 * `<data>/control.json` (port, token and, from this version, pid), POST `quit` to /control with the token.
 *
 * tools: readFile(path) (throws when there is none); alive(pid); post(port, token, body), resolving to the HTTP
 * status, rejecting with the connection's error (its `code`).
 *
 * Resolves to { state: 'not-running' }, { state: 'running', pid?, port } once quit has been taken, or
 * { state: 'error', why } when something answered but didn't take it.
 */
export async function controlOf(dataDir, tools) {
  let info;
  try {
    info = JSON.parse(tools.readFile(join(dataDir, 'control.json')));
  } catch {
    return { state: 'not-running' };
  }
  const pid = Number.isInteger(info.pid) && info.pid > 0 ? info.pid : undefined;
  // A control.json left by an app that has gone: its port may since belong to something else.
  if (pid !== undefined && !tools.alive(pid)) return { state: 'not-running' };
  let status;
  try {
    status = await tools.post(info.port, info.token, 'quit');
  } catch (err) {
    if (err && err.code === 'ECONNREFUSED') return { state: 'not-running' };
    return { state: 'error', why: `its control port didn't answer (${err && err.message ? err.message : String(err)})` };
  }
  if (status !== 200) return { state: 'error', why: `its control port answered ${status} to quit` };
  return pid === undefined ? { state: 'running', port: info.port } : { state: 'running', pid, port: info.port };
}

/**
 * npm run update. Returns the exit code.
 *
 * tools: say(line); git(args), resolving to { code, stdout, stderr }; control(), as controlOf (it asks a running
 * ARIADNE to quit); waitGone(running), resolving to whether it has gone within QUIT_WAIT_MS; setup(), resolving to
 * setup's exit code (a new process, so it runs the pulled code); start(), starting ARIADNE detached.
 */
export async function runUpdate(tools) {
  const say = tools.say;

  const status = await tools.git(['status', '--porcelain']);
  if (status.code !== 0) {
    say(`Not updating: git status failed: ${(status.stderr || status.stdout).trim()}`);
    return 1;
  }
  const files = changedFiles(status.stdout);
  if (files.length) {
    say(`Not updating: this checkout has local changes (${listOf(files)}). Commit or remove them first.`);
    return 1;
  }

  const head = await tools.git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = head.code === 0 ? head.stdout.trim() : '';
  if (branch !== 'main') {
    const where = branch === 'HEAD' ? 'a detached HEAD' : branch || 'no branch git could name';
    say(`Not updating: this checkout is on ${where}, not main. Switch to main first (git switch main).`);
    return 1;
  }

  const running = await tools.control();
  if (running.state === 'error') {
    say(`Not updating: ARIADNE seems to be running, but ${running.why}. Quit it from its tray icon, then run npm run update again.`);
    return 1;
  }
  const wasRunning = running.state === 'running';
  if (wasRunning) {
    say('Quitting ARIADNE…');
    if (!(await tools.waitGone(running))) {
      say("ARIADNE hasn't quit after two minutes: not updating. Quit it from its tray icon, then run npm run update again.");
      return 1;
    }
  }
  const startLater = wasRunning ? ' ARIADNE has not been started again: once this is fixed, start it from the Start menu.' : '';

  say('Pulling main (git pull --ff-only)…');
  const pull = await tools.git(['pull', '--ff-only']);
  if (pull.code !== 0) {
    say(`git pull --ff-only failed: ${(pull.stderr || pull.stdout).trim()}${startLater}`);
    return 1;
  }
  if (pull.stdout.trim()) say(pull.stdout.trim());

  const setup = await tools.setup();
  if (setup !== 0) {
    say(`Setup failed (its reason is above), so the update isn't finished: fix that, then run npm run setup.${startLater}`);
    return 1;
  }

  if (wasRunning) {
    say('Starting ARIADNE again.');
    await tools.start();
  } else {
    say("ARIADNE is up to date. It wasn't running, so it hasn't been started: start it from the Start menu.");
  }
  return 0;
}
