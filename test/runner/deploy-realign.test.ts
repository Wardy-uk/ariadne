// A deployedSha check that fails, end to end with a fake host: it fetches first, says which of three cases it is, never
// changes anything while it reads, and Realign (only when pressed) moves the host's one branch to the matching commit
// and lets the deploy run again. git runs for real in a scratch repo with an origin; the host (ssh) is in memory.

import { execFileSync } from '../helpers/proc.mjs';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DeployRecipe, type DeployStep, type LiveDiagnosis, realignHostCommand, realignLines } from '../../src/core/deploy.js';
import { type DeployTools, realignHost, runDeploy } from '../../src/runner/deploy.js';
import { type Exec, type ExecResult, exec as realExec } from '../../src/runner/exec.js';
import { loadRepoConfig } from '../../src/runner/repos.js';

vi.setConfig({ testTimeout: 30_000 });

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
const fail = (code: number, stderr: string): ExecResult => ({ code, stdout: '', stderr });
const CHECKOUT = '/mnt/data/nuero';
const LIVE_CMD = `git -C ${CHECKOUT} rev-parse HEAD`;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

let root: string;
let repo: string;
let dataDir: string;
let base: string;
let branches = 0;

const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();

beforeEach(() => {
  // The host's path goes through `isHostPath`, which refuses `~`: a runner's temp folder can come as `RUNNER~1`, so take the long form.
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'work-loop-realign-')));
  repo = join(root, 'repo');
  dataDir = join(root, 'data');
  mkdirSync(repo);
  mkdirSync(dataDir);
  git('init', '-q', '-b', 'live');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  mkdirSync(join(repo, 'docs'));
  writeFileSync(join(repo, 'docs', 'a.md'), 'start\n');
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'live', join(root, 'origin.git')]);
  git('remote', 'add', 'origin', join(root, 'origin.git'));
  git('push', '-q', 'origin', 'live');
  git('fetch', '-q', 'origin');
  base = git('rev-parse', 'HEAD');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A docs-only commit merged on origin/live and fetched: the trunk's version of the change. */
function landed(): string {
  git('checkout', '-q', '-b', `change-${branches++}`, 'origin/live');
  writeFileSync(join(repo, 'docs', 'a.md'), `changed ${branches}\n`);
  git('add', '.');
  git('commit', '-q', '-m', 'docs: tidy');
  const sha = git('rev-parse', 'HEAD');
  git('push', '-q', 'origin', 'HEAD:live');
  git('checkout', '-q', 'live');
  git('fetch', '-q', 'origin');
  return sha;
}

/** The same change recommitted: another commit id with the same tree and parent. Computed, never written here. */
function recommitted(of: string, message = 'docs: tidy (again)'): string {
  const tree = git('rev-parse', `${of}^{tree}`);
  const parent = git('rev-parse', `${of}^`);
  const text = `tree ${tree}\nparent ${parent}\nauthor Pi <pi@example.invalid> 1700000000 +0000\ncommitter Pi <pi@example.invalid> 1700000000 +0000\n\n${message}\n`;
  return execFileSync('git', ['hash-object', '-t', 'commit', '--stdin'], { cwd: repo, input: text, encoding: 'utf8' }).trim();
}

/** A commit on the host only, with a tree nothing here has. */
function hostOwn(parent: string, message = 'hotfix on the host'): string {
  const text = `tree ${EMPTY_TREE}\nparent ${parent}\nauthor Pi <pi@example.invalid> 1700000001 +0000\ncommitter Pi <pi@example.invalid> 1700000001 +0000\n\n${message}\n`;
  return execFileSync('git', ['hash-object', '-t', 'commit', '--stdin'], { cwd: repo, input: text, encoding: 'utf8' }).trim();
}

interface HostCommit {
  sha: string;
  tree: string;
  parents: string[];
  subject: string;
}

/** pi5 as the fake sees it: its HEAD, branch, the tracked files with uncommitted changes, and its commits newest first. */
interface Host {
  head: string;
  branch: string;
  dirty: string[];
  log: HostCommit[];
  /** Every command that reached it, and every push that was made to it. */
  commands: string[];
  pushes: string[][];
  /** Makes the push or the host's guarded move fail. */
  pushFails: string | null;
  moveFails: string | null;
}

function host(over: Partial<Host> & Pick<Host, 'head' | 'log'>): Host {
  return { branch: 'live', dirty: [], commands: [], pushes: [], pushFails: null, moveFails: null, ...over };
}

/** Moves the fake host's branch the way the real command would, if its guards pass: a shell isn't run here. */
function simulateMove(h: Host, command: string, plan: { live: string; match: string; tree: string }): ExecResult {
  if (h.moveFails !== null) return fail(1, h.moveFails);
  const tip = h.log.find((c) => c.sha === h.head);
  if (h.head !== plan.live || tip?.tree !== plan.tree || h.dirty.length > 0) return fail(1, '');
  h.head = plan.match;
  h.log = [{ ...(tip as HostCommit), sha: plan.match }, ...h.log.slice(1)];
  return ok('');
}

interface Call {
  file: string;
  args: string[];
}

/** git for real (a push to pi5 is recorded, not made), ssh to the in-memory host; `expected` is the plan the move should carry. */
function fakeExec(h: Host, calls: Call[], expected: () => { live: string; match: string; tree: string } | null = () => null): Exec {
  return async (file, args, opts) => {
    if (file === 'git') {
      calls.push({ file, args });
      if (args[0] === 'push' && args[1]?.startsWith('pi5:')) {
        h.pushes.push(args);
        return h.pushFails === null ? ok('') : fail(1, h.pushFails);
      }
      return realExec(file, args, opts);
    }
    if (file === 'ssh') {
      const command = args[args.length - 1] as string;
      calls.push({ file, args });
      h.commands.push(command);
      if (command === LIVE_CMD) return ok(`${h.head}\n`);
      if (command.includes('log -n 30')) return ok(h.log.map((c) => `${c.sha}\t${c.tree}\t${c.parents.join(' ')}\t${c.subject}`).join('\n') + '\n');
      if (command.includes('echo "branch=')) return ok(`branch=${h.branch}\nhead=${h.head}\n${h.dirty.map((f) => ` M ${f}`).join('\n')}${h.dirty.length ? '\n' : ''}`);
      if (command.includes('git update-ref')) {
        const plan = expected();
        return plan === null ? fail(1, 'unexpected move') : simulateMove(h, command, plan);
      }
      return ok('');
    }
    if (file === 'cmd.exe' || file === 'sh') return ok(`${h.head}\n`);
    throw new Error(`unexpected program ${file}`);
  };
}

const RECIPE_STEPS: DeployStep[] = [
  { name: 'fast-forward live', type: 'ff-trunk' },
  { name: 'record', type: 'ssh', host: 'pi5', command: 'echo recorded' },
];

function setRecipe(deploy: DeployRecipe): void {
  writeFileSync(join(dataDir, 'repos.json'), JSON.stringify({ [repo.replace(/\\/g, '/')]: { name: 'neuro', trunk: 'live', deploy } }));
}

const withCheckout = (...steps: DeployStep[]): DeployRecipe => ({ deployedSha: { host: 'pi5', command: LIVE_CMD, checkout: CHECKOUT }, steps });

function tools(exec: Exec): DeployTools {
  return { exec, fetch, dataDir, appData: undefined, now: () => new Date(2026, 11, 16, 9, 0, 0) };
}

async function attempt(exec: Exec, sha: string) {
  const lines: string[] = [];
  const outcome = await runDeploy(tools(exec), { repoName: 'neuro', repoPath: repo, config: loadRepoConfig(dataDir, repo), sha, dryRun: false, say: (l) => lines.push(l) });
  return { outcome, lines, log: readFileSync(outcome.log, 'utf8') };
}

/** Verbs git must never be asked while a check only reads (a fetch is the one thing it may change, in remote-tracking refs). */
const WRITES = ['push', 'merge', 'reset', 'checkout', 'update-ref', 'branch', 'commit', 'clean', 'stash', 'rebase', 'cherry-pick', 'tag', 'worktree'];

describe('a deployedSha check that fails', () => {
  it('fetches first: a commit merged on origin since the last fetch is found, and the deploy goes on (no ff-trunk step to fetch for it)', async () => {
    // The commit being deployed is known here. Another clone then pushes a newer one; this checkout hasn't fetched it,
    // and the host already runs it.
    const deploying = landed();
    const other = join(root, 'other');
    execFileSync('git', ['clone', '-q', join(root, 'origin.git'), other]);
    execFileSync('git', ['-c', 'user.email=t@e.invalid', '-c', 'user.name=T', 'commit', '-q', '--allow-empty', '-m', 'merged elsewhere'], { cwd: other });
    execFileSync('git', ['push', '-q', 'origin', 'HEAD:live'], { cwd: other });
    const merged = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: other, encoding: 'utf8' }).trim();
    expect(() => git('cat-file', '-e', `${merged}^{commit}`)).toThrow();

    setRecipe(withCheckout({ name: 'record', type: 'ssh', host: 'pi5', command: 'echo recorded' }));
    const h = host({ head: merged, log: [] });
    const calls: Call[] = [];
    const { outcome, lines } = await attempt(fakeExec(h, calls), deploying);
    expect(outcome.ok).toBe(true);
    expect(outcome.diagnosis).toBeUndefined();
    expect(lines).toContain(`live is ${merged.slice(0, 7)}; 0 files changed since`);
    // The order: the host was asked for its live commit, the fetch came after that failed to find it, and no diagnosis was read.
    const order = calls.map((c) => (c.file === 'ssh' ? `ssh ${c.args[c.args.length - 1]}`.slice(0, 40) : `git ${c.args[0]}`));
    const asked = order.findIndex((c) => c.startsWith('ssh git -C'));
    const fetched = order.findIndex((c, i) => i > asked && c === 'git fetch');
    expect(asked).toBeGreaterThan(-1);
    expect(fetched).toBeGreaterThan(asked);
    expect(h.commands.some((c) => c.includes('log -n 30'))).toBe(false);
  });

  it('fetches before reading the host when the live commit is still missing, then diagnoses', async () => {
    const trunk = landed();
    const live = recommitted(trunk);
    setRecipe(withCheckout(...RECIPE_STEPS));
    const h = host({ head: live, log: [{ sha: live, tree: git('rev-parse', `${trunk}^{tree}`), parents: [base], subject: 'docs: tidy (again)' }] });
    const calls: Call[] = [];
    const { outcome } = await attempt(fakeExec(h, calls), trunk);
    expect(outcome.diagnosis?.case).toBe('same-content');
    const fetches = calls.map((c, i) => (c.file === 'git' && c.args[0] === 'fetch' ? i : -1)).filter((i) => i >= 0);
    const firstRead = calls.findIndex((c) => c.file === 'ssh' && (c.args[c.args.length - 1] as string).includes('log -n 30'));
    expect(fetches.length).toBeGreaterThan(0);
    expect(fetches[0]).toBeLessThan(firstRead);
  });

  it('(a) says it is the same content under another commit id, offers Realign with the exact commands, and changes nothing', async () => {
    const trunk = landed();
    const live = recommitted(trunk);
    setRecipe(withCheckout(...RECIPE_STEPS));
    const h = host({ head: live, log: [{ sha: live, tree: git('rev-parse', `${trunk}^{tree}`), parents: [base], subject: 'docs: tidy (again)' }] });
    const calls: Call[] = [];
    const { outcome, lines, log } = await attempt(fakeExec(h, calls), trunk);

    expect(outcome.ok).toBe(false);
    const d = outcome.diagnosis as Extract<LiveDiagnosis, { case: 'same-content' }>;
    expect(d).toMatchObject({ case: 'same-content', host: 'pi5', live, match: trunk, refused: null });
    expect(d.plan).toEqual({ host: 'pi5', checkout: CHECKOUT, branch: 'live', live, match: trunk, tree: git('rev-parse', `${trunk}^{tree}`) });
    expect(lines.at(-1)).toBe(
      `failed deployedSha: the live commit ${live.slice(0, 7)} isn't in ${repo}: pi5 holds the same files and parent as ${trunk.slice(0, 7)} here: the same change committed twice, under two commit ids. Realign pi5 to ${trunk.slice(0, 7)} puts it right.`,
    );
    expect(outcome.error).toBe(lines.at(-1));
    expect(realignLines(d.plan)[1]).toBe(`ssh pi5 ${realignHostCommand(d.plan)}`);
    // Nothing was written: no push, no move, no deploy step; git only read (and fetched).
    expect(h.pushes).toEqual([]);
    expect(h.commands.some((c) => c.includes('update-ref') || c === 'echo recorded')).toBe(false);
    expect(h.head).toBe(live);
    expect(calls.filter((c) => c.file === 'git' && WRITES.includes(c.args[0] as string))).toEqual([]);
    expect(git('rev-parse', 'live')).toBe(base);
    expect(log).toContain('stopped before step 1');
    expect(log).toContain('"case":"same-content"');
  });

  it("(a) refuses to offer Realign when the host's checkout has uncommitted changes to tracked files", async () => {
    const trunk = landed();
    const live = recommitted(trunk);
    setRecipe(withCheckout(...RECIPE_STEPS));
    const h = host({ head: live, dirty: ['docs/a.md'], log: [{ sha: live, tree: git('rev-parse', `${trunk}^{tree}`), parents: [base], subject: 'x' }] });
    const { outcome, lines } = await attempt(fakeExec(h, []), trunk);
    expect(outcome.diagnosis).toMatchObject({ case: 'same-content', refused: "pi5's checkout has uncommitted changes to tracked files (docs/a.md): commit or undo them there first" });
    expect(lines.at(-1)).toContain('Realign is refused');
  });

  it("(b) lists the commits only the host has, offers no Realign, and says ARIADNE never resets it", async () => {
    const trunk = landed();
    const own = hostOwn(base);
    setRecipe(withCheckout(...RECIPE_STEPS));
    const h = host({ head: own, log: [{ sha: own, tree: EMPTY_TREE, parents: [base], subject: 'hotfix on the host' }, { sha: base, tree: git('rev-parse', `${base}^{tree}`), parents: [], subject: 'start' }] });
    const calls: Call[] = [];
    const { outcome, lines, log } = await attempt(fakeExec(h, calls), trunk);
    expect(outcome.diagnosis).toEqual({ case: 'diverged', host: 'pi5', live: own, trunk: 'live', hostOnly: [{ sha: own, subject: 'hotfix on the host' }], more: false });
    expect(lines.at(-1)).toBe(
      `failed deployedSha: the live commit ${own.slice(0, 7)} isn't in ${repo}: pi5 has 1 commit that live doesn't (${own.slice(0, 7)} hotfix on the host). ARIADNE never resets a host: bring them into live by a PR or by hand, then Deploy now.`,
    );
    expect(log).toContain('hotfix on the host');
    expect(h.pushes).toEqual([]);
    expect(h.commands.some((c) => c.includes('update-ref'))).toBe(false);
  });

  it.each([
    ['the recipe has no checkout path', (h: Host) => h, { deployedSha: { host: 'pi5', command: LIVE_CMD }, steps: RECIPE_STEPS }, /no "checkout"/],
    ['the deployedSha command runs on this laptop', (h: Host) => h, { deployedSha: { command: 'echo ' + 'f'.repeat(40) }, steps: RECIPE_STEPS }, /runs on this laptop/],
    ['ssh is down', (h: Host) => h, withCheckout(...RECIPE_STEPS), /Connection timed out/],
    ["the host's answer is not a git log", (h: Host) => h, withCheckout(...RECIPE_STEPS), /wasn't in the form ARIADNE reads/],
  ])('(c) says it could not tell, and why, when %s', async (name, change, recipe, why) => {
    const trunk = landed();
    const live = name.includes('laptop') ? 'f'.repeat(40) : recommitted(trunk);
    setRecipe(recipe as DeployRecipe);
    const h = change(host({ head: live, log: [] }));
    // For "down": the deployedSha read itself works; the reads after it fail.
    const exec = fakeExec(h, []);
    const down: Exec =
      name === 'ssh is down'
        ? async (file, args, opts) => {
            const command = args[args.length - 1] as string;
            return file === 'ssh' && command !== LIVE_CMD ? fail(255, 'ssh: connect to host pi5 port 22: Connection timed out') : exec(file, args, opts);
          }
        : exec;
    const garbled: Exec = name.includes('not a git log')
      ? async (file, args, opts) => (file === 'ssh' && (args[args.length - 1] as string).includes('log -n 30') ? ok('fatal: not a git repository\n') : down(file, args, opts))
      : down;
    const { outcome, lines } = await attempt(garbled, trunk);
    expect(outcome.ok).toBe(false);
    expect(outcome.diagnosis).toMatchObject({ case: 'unknown' });
    expect((outcome.diagnosis as { why: string }).why).toMatch(why);
    expect(lines.at(-1)).toMatch(/^failed deployedSha: the live commit [0-9a-f]{7} isn't in .+, and ARIADNE couldn't tell why: /);
    expect(lines.at(-1)).not.toContain('git fetch, then try again');
  });
});

describe('Realign', () => {
  /** A trunk commit, the host's recommit of it, and a recipe whose host is the fake. */
  function scene(over: Partial<Host> = {}) {
    const trunk = landed();
    const live = recommitted(trunk);
    const tree = git('rev-parse', `${trunk}^{tree}`);
    setRecipe(withCheckout(...RECIPE_STEPS));
    const h = host({ head: live, log: [{ sha: live, tree, parents: [git('rev-parse', `${trunk}^`)], subject: 'docs: tidy (again)' }], ...over });
    const plan = { live, match: trunk, tree };
    const calls: Call[] = [];
    return { trunk, live, tree, h, calls, plan, exec: fakeExec(h, calls, () => plan) };
  }
  const press = (s: ReturnType<typeof scene>, logFile: string | null = null) =>
    realignHost({ exec: s.exec }, { repoPath: repo, config: loadRepoConfig(dataDir, repo), live: s.live, to: s.trunk, logFile });

  it('pushes the matching commit to the host, moves its branch with the one guarded command, and the deploy then runs again to the end', async () => {
    const s = scene();
    const first = await attempt(s.exec, s.trunk);
    expect(first.outcome.ok).toBe(false);
    expect(s.h.pushes).toEqual([]);

    const done = await press(s, first.outcome.log);
    expect(done.ok).toBe(true);
    expect(done.host).toBe('pi5');
    expect(done.to).toBe(s.trunk);
    // Exactly the commands the card showed, in order, and nothing else was pushed or moved.
    const shown = realignLines((first.outcome.diagnosis as Extract<LiveDiagnosis, { case: 'same-content' }>).plan);
    expect(done.commands).toEqual(shown);
    expect(s.h.pushes).toEqual([['push', `pi5:${CHECKOUT}`, `${s.trunk}:refs/ariadne/realign-${s.trunk.slice(0, 7)}`]]);
    expect(s.h.commands.filter((c) => c.includes('update-ref'))).toEqual([realignHostCommand((first.outcome.diagnosis as Extract<LiveDiagnosis, { case: 'same-content' }>).plan)]);
    expect(s.h.head).toBe(s.trunk);
    expect(done.result).toContain(`moved live on pi5 from ${s.live.slice(0, 7)} to ${s.trunk.slice(0, 7)}`);
    expect(done.result).toContain('no file changed');
    // What ran and its result are in the failed attempt's log.
    const log = readFileSync(first.outcome.log, 'utf8');
    expect(log).toContain(`$ ${shown[0]}`);
    expect(log).toContain(`$ ${shown[1]}`);
    expect(log).toContain('moved live on pi5');

    // The check, made again, passes and the deploy carries on.
    const again = await attempt(s.exec, s.trunk);
    expect(again.outcome).toMatchObject({ ok: true, error: null });
    expect(again.lines).toContain('ran record');
    expect(s.h.commands).toContain('echo recorded');
    expect(git('rev-parse', 'live')).toBe(s.trunk);
  });

  it('never forces: every push it makes is one new ref named for the commit, with no force, delete or mirror flag', async () => {
    const s = scene();
    await press(s);
    const pushes = s.calls.filter((c) => c.file === 'git' && c.args[0] === 'push').map((c) => c.args);
    expect(pushes).toHaveLength(1);
    for (const args of pushes) {
      expect(args.join(' ')).not.toMatch(/--force|--delete|--mirror|--prune|(^| )-f( |$)|(^| )\+/);
      expect(args[2]).toMatch(new RegExp(`^${s.trunk}:refs/ariadne/realign-[0-9a-f]{7}$`));
    }
  });

  it('the source holds no way to force, delete or reset', () => {
    const source = readFileSync('src/runner/deploy.ts', 'utf8') + readFileSync('src/core/deploy.ts', 'utf8');
    expect(source).not.toMatch(/--force|--delete|--mirror|force-with-lease|reset --hard|git reset/);
    expect(source).not.toMatch(/'-f'|`\+\$\{/);
  });

  it('is refused, with nothing pushed or moved, when the host has uncommitted changes to tracked files', async () => {
    const s = scene({ dirty: ['docs/a.md'] });
    const r = await press(s);
    expect(r.ok).toBe(false);
    expect(r.result).toMatch(/uncommitted changes to tracked files \(docs\/a\.md\)/);
    expect(s.h.pushes).toEqual([]);
    expect(s.h.commands.some((c) => c.includes('update-ref'))).toBe(false);
    expect(s.h.head).toBe(s.live);
  });

  it('is refused when the trees differ: the host has commits of its own, nothing is pushed or moved', async () => {
    const trunk = landed();
    const own = hostOwn(base);
    setRecipe(withCheckout(...RECIPE_STEPS));
    const h = host({ head: own, log: [{ sha: own, tree: EMPTY_TREE, parents: [base], subject: 'hotfix' }] });
    const r = await realignHost({ exec: fakeExec(h, []) }, { repoPath: repo, config: loadRepoConfig(dataDir, repo), live: own, to: trunk });
    expect(r.ok).toBe(false);
    expect(r.result).toMatch(/pi5 has 1 commit that live doesn't/);
    expect(h.pushes).toEqual([]);
    expect(h.commands.some((c) => c.includes('update-ref'))).toBe(false);
  });

  it('is refused when the live commit is no longer the one the card showed', async () => {
    const s = scene();
    const stale = await realignHost({ exec: s.exec }, { repoPath: repo, config: loadRepoConfig(dataDir, repo), live: 'e'.repeat(40), to: s.trunk });
    expect(stale.ok).toBe(false);
    expect(stale.result).toMatch(/the live commit is no longer eeeeeee/);
    expect(s.h.pushes).toEqual([]);
  });

  it('is refused when the matching commit is not the one offered', async () => {
    const s = scene();
    const r = await realignHost({ exec: s.exec }, { repoPath: repo, config: loadRepoConfig(dataDir, repo), live: s.live, to: base });
    expect(r.ok).toBe(false);
    expect(r.result).toMatch(/the matching commit is now/);
    expect(s.h.pushes).toEqual([]);
  });

  it('a failed push stops it before the host moves anything; a host that refuses its checks says so, and is not moved', async () => {
    const pushFail = scene({ pushFails: 'ssh: Permission denied (publickey).' });
    const a = await press(pushFail);
    expect(a).toMatchObject({ ok: false });
    expect(a.result).toContain('pushing');
    expect(a.result).toContain('Permission denied');
    expect(pushFail.h.commands.some((c) => c.includes('update-ref'))).toBe(false);

    const moveFail = scene({ moveFails: '' });
    const b = await press(moveFail);
    expect(b.ok).toBe(false);
    expect(b.result).toBe('pi5 refused: its checks failed, so its branch was not moved');
    expect(moveFail.h.head).toBe(moveFail.live);
  });

  it('the host command refuses on the host itself: it checks again there, so a change since the read moves nothing', async () => {
    // The host's checkout gets a tracked-file change between ARIADNE's read and the move: the guarded command fails.
    const s = scene();
    const exec: Exec = async (file, args, opts) => {
      const command = args[args.length - 1] as string;
      if (file === 'ssh' && command.includes('git update-ref')) s.h.dirty = ['docs/a.md'];
      return s.exec(file, args, opts);
    };
    const r = await realignHost({ exec }, { repoPath: repo, config: loadRepoConfig(dataDir, repo), live: s.live, to: s.trunk });
    expect(r.ok).toBe(false);
    expect(r.result).toMatch(/its checks failed, so its branch was not moved/);
    expect(s.h.head).toBe(s.live);
  });
});

// The guarded command itself, in a real shell on a real repository (skipped where there is no `sh`).
const sh = ((): string | null => {
  try {
    return execFileSync('sh', ['-c', 'echo ok'], { encoding: 'utf8' }).trim() === 'ok' ? 'sh' : null;
  } catch {
    return null;
  }
})();

/** A folder's path as the host's shell takes it: `/c/Users/...` for Git Bash on Windows. */
function posix(p: string): string {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  return m ? `/${(m[1] as string).toLowerCase()}/${(m[2] as string).replace(/\\/g, '/')}` : p.replace(/\\/g, '/');
}

describe.skipIf(sh === null)('the host command, in a real shell', () => {
  let hostDir: string;
  const hg = (...args: string[]): string => execFileSync('git', args, { cwd: hostDir, encoding: 'utf8' }).trim();
  let live: string;
  let match: string;
  let tree: string;

  beforeEach(() => {
    hostDir = join(root, 'host');
    mkdirSync(hostDir);
    hg('init', '-q', '-b', 'main');
    hg('config', 'user.email', 'pi@example.invalid');
    hg('config', 'user.name', 'Pi');
    hg('config', 'core.autocrlf', 'false');
    writeFileSync(join(hostDir, 'a.txt'), 'one\n');
    hg('add', '.');
    hg('commit', '-q', '-m', 'first');
    writeFileSync(join(hostDir, 'a.txt'), 'two\n');
    hg('commit', '-q', '-a', '-m', 'change');
    live = hg('rev-parse', 'HEAD');
    tree = hg('rev-parse', 'HEAD^{tree}');
    // The same change recommitted, which the host already has (Realign's push put it there).
    match = hg('commit-tree', tree, '-p', hg('rev-parse', 'HEAD^'), '-m', 'change (again)');
  });

  const command = (over: Partial<{ live: string; match: string; tree: string; branch: string }> = {}): string =>
    realignHostCommand({ host: 'pi5', checkout: posix(hostDir), branch: 'main', live, match, tree, ...over });
  const runIt = (c: string): number => {
    try {
      execFileSync('sh', ['-c', c], { stdio: 'ignore' });
      return 0;
    } catch (err) {
      return (err as { status?: number }).status ?? 1;
    }
  };

  it('moves the one branch to the matching commit, changes no file, and leaves the old commit in the reflog', () => {
    expect(runIt(command())).toBe(0);
    expect(hg('rev-parse', 'main')).toBe(match);
    expect(hg('rev-parse', 'HEAD')).toBe(match);
    expect(hg('status', '--porcelain')).toBe('');
    expect(readFileSync(join(hostDir, 'a.txt'), 'utf8').replace(/\r/g, '')).toBe('two\n');
    expect(hg('reflog', 'show', 'main')).toContain('ariadne: realign to');
    expect(hg('cat-file', '-t', live)).toBe('commit');
  });

  it('allows untracked files', () => {
    writeFileSync(join(hostDir, 'notes.txt'), 'scratch\n');
    expect(runIt(command())).toBe(0);
    expect(hg('rev-parse', 'main')).toBe(match);
  });

  it.each([
    ['a tracked file is modified', () => writeFileSync(join(hostDir, 'a.txt'), 'edited\n')],
    ['a tracked change is staged', () => (writeFileSync(join(hostDir, 'a.txt'), 'staged\n'), hg('add', 'a.txt'))],
  ])('refuses, moving nothing, when %s', (_name, change) => {
    change();
    expect(runIt(command())).not.toBe(0);
    expect(hg('rev-parse', 'main')).toBe(live);
  });

  it('refuses when the trees differ, when the branch is not the checked-out one, or when the branch has moved since the read', () => {
    writeFileSync(join(hostDir, 'b.txt'), 'x\n');
    hg('add', 'b.txt');
    hg('commit', '-q', '-m', 'other');
    const other = hg('rev-parse', 'HEAD');
    hg('reset', '-q', '--hard', live);
    // The match's tree differs from the one the diagnosis read.
    expect(runIt(command({ match: other }))).not.toBe(0);
    expect(runIt(command({ branch: 'other' }))).not.toBe(0);
    // The branch has moved on: the compare-and-swap's old value no longer holds.
    hg('reset', '-q', '--hard', other);
    expect(runIt(command())).not.toBe(0);
    expect(hg('rev-parse', 'main')).toBe(other);
  });

  it('refuses when the matching commit is not on the host (the push did not happen)', () => {
    expect(runIt(command({ match: 'd'.repeat(40) }))).not.toBe(0);
    expect(hg('rev-parse', 'main')).toBe(live);
  });
});
