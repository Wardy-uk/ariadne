// npm run update: brings a clone of this repo up to date with main and sets it up again.
//
//   refuses, before touching anything, if the checkout has local changes or isn't on main
//   quits ARIADNE through its control endpoint if it is running, and waits for it to be gone
//   git pull --ff-only, then npm run setup's script as a new process (the pull may have changed it)
//   starts ARIADNE again, the way the Start menu shortcut does, if it was running
//
// The logic is in update-lib.mjs. This file only wires in the real tools.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchOf } from './setup-lib.mjs';
import { QUIT_WAIT_MS, controlOf, runUpdate } from './update-lib.mjs';

const checkout = resolve(fileURLToPath(new URL('..', import.meta.url)));
// The data folder the app and the dev host use (src/app/main.ts, src/host.ts, src/ctl.ts).
const dataDir = join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'work-loop');
const say = (line) => console.log(line);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Whether the process is still there: signal 0 only checks. EPERM means it is there but not ours to signal. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function git(args) {
  return new Promise((done) => {
    const child = spawn('git', args, { cwd: checkout, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c));
    child.on('error', (err) => done({ code: 1, stdout, stderr: `couldn't run git: ${err.message}` }));
    child.on('close', (code) => done({ code: code ?? 1, stdout, stderr }));
  });
}

function post(port, token, text) {
  const body = Buffer.from(text, 'utf8');
  return new Promise((done, fail) => {
    const req = request(
      { host: '127.0.0.1', port, path: '/control', method: 'POST', headers: { 'x-work-loop-token': token, 'content-length': body.length } },
      (res) => {
        res.resume();
        res.on('end', () => done(res.statusCode));
        res.on('error', fail);
      },
    );
    req.on('error', fail);
    req.end(body);
  });
}

/** Whether something still listens on the port. */
function listening(port) {
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
  });
}

/**
 * Waits for the quit ARIADNE to be gone: its process, when control.json names it, else its control port. The
 * single-instance lock goes with the process, and a new start made while it is still held quits at once.
 */
async function waitGone(running) {
  const end = Date.now() + QUIT_WAIT_MS;
  const stillThere = running.pid !== undefined ? async () => alive(running.pid) : () => listening(running.port);
  while (await stillThere()) {
    if (Date.now() > end) return false;
    await sleep(500);
  }
  // The port can close before the process (and its lock) is gone: give it longer without a pid.
  await sleep(running.pid !== undefined ? 1000 : 2000);
  return true;
}

function setup() {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(checkout, 'scripts', 'setup.mjs')], { cwd: checkout, stdio: 'inherit' });
    child.on('error', (err) => {
      say(`Couldn't run setup: ${err.message}`);
      done(1);
    });
    child.on('exit', (code) => done(code ?? 1));
  });
}

/** Starts ARIADNE as the shortcut does, detached from this terminal, with none of npm's own variables. */
function start() {
  const launch = launchOf(checkout);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k) && k !== 'ELECTRON_RUN_AS_NODE'));
  const child = spawn(launch.file, launch.args, { cwd: launch.cwd, env, detached: true, stdio: 'ignore' });
  child.on('error', (err) => say(`Couldn't start ARIADNE (${err.message}): start it from the Start menu.`));
  child.unref();
}

runUpdate({
  say,
  git,
  control: () => controlOf(dataDir, { readFile: (path) => readFileSync(path, 'utf8'), alive, post }),
  waitGone,
  setup,
  start,
}).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    say(`Update stopped: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
