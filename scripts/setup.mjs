// npm run setup: makes a clone of this repo ready to run ARIADNE, and is safe to run again at any time.
//
//   checks Node (package.json's engines.node) and git (2.38 or later), saying in words what's missing
//   npm ci (package.json's allowScripts approves electron's and esbuild's install scripts, nothing else)
//   checks Electron's files, running Electron's own download if they aren't there
//   npm run app:build
//   the shortcut "ARIADNE" in the Start menu and on the desktop (Windows), made again each run in case the checkout
//   has moved
//   prints the `claude mcp add` line for the ARIADNE MCP server, and at a terminal asks whether to run it
//
// The logic is in setup-lib.mjs. This file only wires in the real tools. Like setup-lib, it keeps to syntax an old
// Node can parse.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { SHORTCUT_SCRIPT, parseGitVersion, runSetup, shortcutEnv } from './setup-lib.mjs';

const checkout = resolve(fileURLToPath(new URL('..', import.meta.url)));
const say = (line) => console.log(line);

function gitVersion() {
  try {
    return parseGitVersion(execFileSync('git', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch (err) {
    return null;
  }
}

/** Runs a command in the checkout with its output shown as it comes; resolves to its exit code. */
function run(file, args, options) {
  return new Promise((done) => {
    const child = spawn(file, args, Object.assign({ cwd: checkout, stdio: 'inherit' }, options || {}));
    child.on('error', (err) => {
      say(`Couldn't run ${file}: ${err.message}`);
      done(1);
    });
    child.on('exit', (code) => done(code === null ? 1 : code));
  });
}

/** npm itself: the npm running this script when there is one, else npm on PATH (a .cmd on Windows, so through cmd). */
function npm(args) {
  const npmCli = process.env.npm_execpath;
  if (npmCli && /\.c?js$/.test(npmCli)) return run(process.execPath, [npmCli].concat(args));
  if (process.platform !== 'win32') return run('npm', args);
  return run('cmd.exe', ['/d', '/s', '/c', `"npm ${args.join(' ')}"`], { windowsVerbatimArguments: true });
}

function makeShortcut() {
  const appData = process.env.APPDATA;
  if (!appData) return Promise.resolve('APPDATA is not set, so the Start menu folder is unknown');
  // -EncodedCommand (UTF-16LE, base64) so no quoting rule touches the script on its way in.
  const encoded = Buffer.from(SHORTCUT_SCRIPT, 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    env: Object.assign({}, process.env, shortcutEnv(checkout, appData)),
    encoding: 'utf8',
    windowsHide: true,
  });
  if (r.error) return Promise.resolve(r.error.message);
  if (r.status !== 0) return Promise.resolve((r.stderr || r.stdout || `PowerShell exit code ${r.status}`).trim().split('\n').slice(-3).join(' '));
  return Promise.resolve(null);
}

/** A yes or no at the terminal. Only offered when setup runs at one (npm run update's setup has none, so asks nothing). */
function ask(question) {
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      done(/^y(es)?$/i.test(String(answer).trim()));
    });
  });
}

/** claude itself, from PATH (an .exe or an npm .cmd on Windows, so through cmd there). */
function claude(args) {
  if (process.platform !== 'win32') return run('claude', args);
  const line = ['claude'].concat(args.map((a) => (/[\s\\"]/.test(a) ? `"${a}"` : a))).join(' ');
  return run('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true });
}

const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const engines = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8')).engines;

runSetup({
  say,
  nodeVersion: process.version,
  gitVersion: gitVersion(),
  engines: engines && engines.node,
  npm,
  node: (args) => run(process.execPath, args),
  electronDir: join(checkout, 'node_modules', 'electron'),
  fs: { existsSync, readFileSync },
  platform: process.platform,
  makeShortcut,
  checkout,
  nodePath: process.execPath,
  ask: interactive ? ask : undefined,
  claude: interactive ? claude : undefined,
}).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    say(`Setup stopped: ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  },
);
