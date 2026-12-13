// A dev host for the runner, without the desktop app: one long-running process that owns the jobs. Commands come
// from stdin, or from `npm run ctl -- <command>`. Run this or the app (npm run app), never both: each owns the jobs.
//
//   npm run host [-- --data <dir>] [--approval-minutes <n>]

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { control, controlRoute } from './control.js';
import { childEnv, resolveClaude } from './runner/claude.js';
import { deployer } from './runner/deploy.js';
import { exec } from './runner/exec.js';
import { Projects, watchProjects } from './runner/projects.js';
import { knownRepos } from './runner/repos.js';
import { Runner } from './runner/runner.js';
import { Setup } from './runner/setup.js';
import { Store } from './store/store.js';

function option(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : (process.argv[i + 1] ?? fallback);
}

// Outside any folder with a CLAUDE.md: a step's session would load one from a parent folder of its worktree.
const dataDir = option('--data', join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'work-loop'));
const approvalMinutes = Number(option('--approval-minutes', '30'));
mkdirSync(dataDir, { recursive: true });

const token = randomBytes(16).toString('hex');
const store = new Store(join(dataDir, 'jobs.sqlite'));
const say = (text: string): void => console.log(`${new Date().toLocaleTimeString()}  ${text}`);

// The one claude every step and resume uses, found once now.
const claude = resolveClaude(childEnv(process.env));
say(`claude ${claude.version ?? '(version unknown)'} at ${claude.file}`);

const runner: Runner = new Runner({
  store,
  dataDir,
  claude,
  hookScript: fileURLToPath(new URL('../hook/permission-request.mjs', import.meta.url)),
  safeRemove: fileURLToPath(new URL('../scripts/safe-remove/safe-remove.cjs', import.meta.url)),
  approvalTimeoutMs: approvalMinutes * 60_000,
  notify: (_jobId, text) => say(text),
  // Keep going looks again whenever a job changes: one merged may offer the next.
  onChange: () => void projects.tick(),
  extraRoute: controlRoute(token, (line, sayLine) => command(line, sayLine)),
  signInProbe: (tool) => setup.probe(tool),
});
// `ctl setup` lists the rows here too. No window, so no Install or Sign in tabs; a tool signed in again frees its jobs.
const setup: Setup = new Setup({
  exec,
  setPath: (path) => (process.env.PATH = path),
  claude: () => claude,
  repos: () => knownRepos(dataDir),
  held: () => runner.heldOn(),
  onSignedIn: (tool) => {
    if (runner.signedIn(tool) > 0) say(`${tool} is signed in again: its jobs carry on`);
  },
});
const projects: Projects = new Projects({ dataDir, store, add: (input) => runner.add(input) });
const deploy = deployer({ exec, fetch, dataDir, appData: process.env.APPDATA });
const command = control(runner, store, shutdown, undefined, projects, deploy, setup);
const unwatchProjects = watchProjects(dataDir, () => void projects.tick());

function shutdown(): void {
  setup.stop();
  projects.stop();
  unwatchProjects();
  runner.stop();
  store.close();
  setTimeout(() => process.exit(0), 100);
}

await runner.start();
void projects.tick();
void setup.start();
// pid: npm run update waits for this process to be gone after it asks it to quit.
writeFileSync(join(dataDir, 'control.json'), JSON.stringify({ port: runner.serverPort, token, pid: process.pid }));
say(`ARIADNE dev host on 127.0.0.1:${runner.serverPort}, data in ${dataDir}`);
createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim()) void command(line.trim(), (l) => console.log(l)).then((out) => console.log(out));
});
process.on('SIGINT', shutdown);
