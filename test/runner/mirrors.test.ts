// Mirrors (docs/mirrors.md): the setting, the two pushes and what they do on a failure, against a fake git that keeps a call
// log (and so can be checked for any force or delete), and against real git with bare scratch remotes.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeGit, lines, sha, world, type Call } from '../helpers/fake-git.js';
import { execFileSync } from '../helpers/proc.mjs';
import { type Exec, type ExecResult, exec as realExec } from '../../src/runner/exec.js';
import { branchPushArgs, followTrunk, mirrorBranch, trunkPushArgs, whyOf } from '../../src/runner/mirrors.js';
import { type RepoConfig, isCheckFailed, mirrorsOf, registerRepo, repoMirrorRows, setMirrors } from '../../src/runner/repos.js';

vi.setConfig({ testTimeout: 30_000 });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-mirrors-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('mirrorsOf', () => {
  it('is [] for a repo with no mirrors, and for an empty list', () => {
    expect(mirrorsOf({})).toEqual([]);
    expect(mirrorsOf({ mirrors: [] })).toEqual([]);
    expect(mirrorsOf({ prRemote: 'azdo' })).toEqual([]);
  });

  it('gives the list as written', () => {
    expect(mirrorsOf({ prRemote: 'azdo', mirrors: ['github', 'bb'] })).toEqual(['github', 'bb']);
  });

  it('throws, naming mirrors, for a value that is not a list, a name git could read as an option, a duplicate, or the PR remote itself', () => {
    const bad: [RepoConfig | object, string][] = [
      [{ mirrors: 'gh' }, 'must be a list'],
      [{ mirrors: { gh: 1 } }, 'must be a list'],
      [{ mirrors: ['--x'] }, '"--x"'],
      [{ mirrors: ['-f'] }, '"-f"'],
      [{ mirrors: ['a b'] }, '"a b"'],
      [{ mirrors: [3] }, '3'],
      [{ mirrors: ['gh', 'gh'] }, '"gh" twice'],
      [{ mirrors: ['origin'] }, 'the PR remote'],
      [{ prRemote: 'azdo', mirrors: ['azdo'] }, 'the PR remote'],
    ];
    for (const [config, why] of bad) {
      expect(() => mirrorsOf(config as RepoConfig), JSON.stringify(config)).toThrow(/^mirrors in repos\.json/);
      expect(() => mirrorsOf(config as RepoConfig), JSON.stringify(config)).toThrow(why);
    }
  });

  it("origin is fine as a mirror when the PR remote is another remote (NOVA: PRs to azdo, a copy in origin)", () => {
    expect(mirrorsOf({ prRemote: 'azdo', mirrors: ['origin'] })).toEqual(['origin']);
  });
});

/** A git that answers `git remote` and keeps repos.json's remotes honest, for the settings. */
const remotesGit = (remotes: string[]): { exec: Exec; calls: string[][] } => {
  const calls: string[][] = [];
  const exec: Exec = async (_f, args) => {
    calls.push(args);
    return { code: 0, stdout: args[0] === 'remote' && args.length === 1 ? `${remotes.join('\n')}\n` : '', stderr: '' };
  };
  return { exec, calls };
};

describe('setMirrors', () => {
  const A = 'C:/r/nova';
  const B = 'C:/r/tally';
  const original = (): Record<string, RepoConfig> => ({
    [A]: { name: 'nova', prRemote: 'azdo', trunk: 'live', protectTrunk: true, commands: { test: 'npm test' } },
    [B]: { name: 'tally', protectTrunk: false, mirrors: ['gh'] },
  });
  const write = (all: object): void => writeFileSync(join(dir, 'repos.json'), `${JSON.stringify(all, null, 2)}\n`);
  const read = (): string => readFileSync(join(dir, 'repos.json'), 'utf8');

  it('adds a mirror to that repo only: every other key and every other repo is written back as it was', async () => {
    write(original());
    await setMirrors(remotesGit(['azdo', 'github']).exec, dir, A, ['github']);
    const expected = original();
    (expected[A] as RepoConfig).mirrors = ['github'];
    expect(read()).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    expect(JSON.parse(read())[B]).toEqual(original()[B]);
  });

  it('removing the last mirror removes the key, leaving the rest', async () => {
    write(original());
    await setMirrors(remotesGit(['origin', 'gh']).exec, dir, B, []);
    const expected = original();
    delete (expected[B] as RepoConfig).mirrors;
    expect(read()).toBe(`${JSON.stringify(expected, null, 2)}\n`);
  });

  it("refuses, writing nothing, a remote the checkout doesn't have, a bad name, or the PR remote", async () => {
    write(original());
    const before = read();
    const git = remotesGit(['azdo', 'github']);
    await expect(setMirrors(git.exec, dir, A, ['nope'])).rejects.toThrow('no remote called "nope"');
    await expect(setMirrors(git.exec, dir, A, ['--x'])).rejects.toThrow(/^mirrors in repos\.json/);
    await expect(setMirrors(git.exec, dir, A, ['azdo'])).rejects.toThrow('the PR remote');
    await expect(setMirrors(git.exec, dir, 'C:/r/other', ['github'])).rejects.toThrow("isn't in repos.json");
    expect(read()).toBe(before);
  });

  it('repoMirrorRows lists each repo with its PR remote, mirrors and the checkout\'s other remotes, and a bad setting as an error', async () => {
    write({ ...original(), 'C:/r/broken': { name: 'broken', mirrors: 'x' } });
    const rows = await repoMirrorRows(remotesGit(['azdo', 'github']).exec, dir);
    // The folders aren't on disk, so no remote is read for them.
    expect(rows.find((r) => r.name === 'nova')).toMatchObject({ prRemote: 'azdo', mirrors: [], otherRemotes: [], error: null });
    expect(rows.find((r) => r.name === 'tally')).toMatchObject({ mirrors: ['gh'] });
    expect(rows.find((r) => r.name === 'broken')?.error).toContain('mirrors in repos.json');
    const real = join(dir, 'real');
    mkdirSync(real);
    write({ [real.replace(/\\/g, '/')]: { name: 'real', prRemote: 'azdo' } });
    const onDisk = await repoMirrorRows(remotesGit(['azdo', 'github', 'bb']).exec, dir);
    expect(onDisk[0]).toMatchObject({ prRemote: 'azdo', otherRemotes: ['github', 'bb'] });
  });
});

describe('Add a repo offers the checkout\'s other remotes', () => {
  /** A git for registerRepo: its remotes, and an origin that answers. */
  const git = (remotes: string[]): Exec => async (_f, args, opts) => {
    const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
    if (args[0] === '--version') return ok('git version 2.47.1\n');
    if (args[0] === 'rev-parse') return ok(String(opts?.cwd ?? '').replace(/\\/g, '/'));
    if (args[0] === 'remote' && args[1] === 'get-url') return ok('https://github.com/someone/nova.git\n');
    if (args[0] === 'remote') return ok(`${remotes.join('\n')}\n`);
    if (args[0] === 'ls-remote') return ok('ref: refs/heads/main\tHEAD\nabc\tHEAD\n');
    return ok();
  };
  const folder = (name: string): string => {
    const path = join(dir, name);
    mkdirSync(path);
    return path;
  };

  it('a checkout with origin and gh reports gh; with one remote it reports none', async () => {
    const two = await registerRepo(git(['origin', 'gh']), dir, folder('two'), 'personal');
    if (isCheckFailed(two)) throw new Error('not added');
    expect(two.otherRemotes).toEqual(['gh']);
    const one = await registerRepo(git(['origin']), dir, folder('one'), 'personal');
    if (isCheckFailed(one)) throw new Error('not added');
    expect(one.otherRemotes).toBeUndefined();
    expect('otherRemotes' in one).toBe(false);
  });

  it('a repo whose PR remote is azdo is offered origin and gh, not azdo', async () => {
    const make = async (): Promise<ExecResult> => ({ code: 0, stdout: '', stderr: '' });
    void make;
    const exec: Exec = async (f, args, opts) => {
      if (args[0] === 'remote' && args[1] === 'get-url') {
        return { code: 0, stdout: 'https://tfs.example.test/tfs/Coll/Proj/_git/nova\n', stderr: '' };
      }
      return git(['origin', 'azdo', 'gh'])(f, args, opts);
    };
    const repo = await registerRepo(exec, dir, folder('nova'), 'business');
    if (isCheckFailed(repo)) throw new Error('not added');
    expect(repo.prRemote).toBe('origin');
    expect(repo.otherRemotes).toEqual(['azdo', 'gh']);
  });
});

const ws = { worktree: 'C:/work/job-1', branch: 'work-loop/job-1' };

/** Every git call that any test in this file made, for the last check. */
const everyCall: Call[] = [];

describe('mirrorBranch', () => {
  it('with no mirrors makes no git call at all', async () => {
    const git = fakeGit(world({}));
    expect(await mirrorBranch(git.exec, ws, [])).toEqual([]);
    expect(git.calls).toEqual([]);
  });

  it('pushes the branch to each mirror by its full ref, in the job\'s worktree, with git\'s prompts off, and reports each apart', async () => {
    const w = world({ gh: {}, bb: {} });
    const git = fakeGit(w);
    const results = await mirrorBranch(git.exec, ws, ['gh', 'bb']);
    expect(results).toEqual([{ remote: 'gh', ok: true }, { remote: 'bb', ok: true }]);
    expect(lines(git.calls)).toEqual([
      'git push gh refs/heads/work-loop/job-1:refs/heads/work-loop/job-1',
      'git push bb refs/heads/work-loop/job-1:refs/heads/work-loop/job-1',
    ]);
    for (const c of git.calls) {
      expect(c.cwd).toBe('C:/work/job-1');
      expect(c.env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
    }
    everyCall.push(...git.calls);
  });

  it("one mirror failing doesn't stop the next, and the reason is git's own line, not its `To <url>` header", async () => {
    const w = world({ gh: {}, bb: {} });
    w.failPush.gh = "fatal: unable to access 'https://example.test/gh.git/': Could not resolve host: example.test";
    const git = fakeGit(w);
    const results = await mirrorBranch(git.exec, ws, ['gh', 'bb']);
    expect(results[0]).toEqual({ remote: 'gh', ok: false, why: "unable to access 'https://example.test/gh.git/': Could not resolve host: example.test" });
    expect(results[1]).toEqual({ remote: 'bb', ok: true });
    expect(git.calls).toHaveLength(2);
    everyCall.push(...git.calls);
  });

  it('a login failure is worded as one, and a secret in git\'s line is hidden', async () => {
    const w = world({ gh: {} });
    w.failPush.gh = 'fatal: Authentication failed for https://x:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/o/r.git';
    const [r] = await mirrorBranch(fakeGit(w).exec, ws, ['gh']);
    expect(r?.ok).toBe(false);
    expect(r?.why).toContain('git has no working login for gh');
    expect(r?.why).not.toContain('ghp_');
  });

  it('a git that cannot run is a result, not a throw', async () => {
    const exec: Exec = async () => {
      throw new Error('spawn git ENOENT');
    };
    expect(await mirrorBranch(exec, ws, ['gh'])).toEqual([{ remote: 'gh', ok: false, why: 'spawn git ENOENT' }]);
  });

  it("only a job's own work-loop/<job> branch ever goes: any other is a result with no push", async () => {
    const git = fakeGit(world({ gh: {} }));
    const [r] = await mirrorBranch(git.exec, { worktree: 'C:/w', branch: 'main' }, ['gh']);
    expect(r).toMatchObject({ ok: false });
    expect(r?.why).toContain('work-loop/<job>');
    expect(git.calls).toEqual([]);
  });
});

describe('followTrunk', () => {
  const T = 'C:/checkout';

  it('with no mirrors makes no git call at all', async () => {
    const git = fakeGit(world({}));
    expect(await followTrunk(git.exec, T, 'azdo', 'main', [])).toEqual([]);
    expect(git.calls).toEqual([]);
  });

  it("a mirror behind the PR remote's trunk gets that commit pushed onto its trunk: `<sha>:refs/heads/<trunk>`, one push each", async () => {
    // azdo's main moved on (the merge, c3); gh and bb are still at c2 and c1, both behind.
    const w = world({ azdo: { main: sha(3) }, gh: { main: sha(2) }, bb: { main: sha(1) } });
    const git = fakeGit(w);
    const results = await followTrunk(git.exec, T, 'azdo', 'main', ['gh', 'bb']);
    expect(results).toEqual([{ remote: 'gh', state: 'pushed' }, { remote: 'bb', state: 'pushed' }]);
    expect(git.calls.filter((c) => c.args[0] === 'push').map((c) => c.args)).toEqual([
      ['push', 'gh', `${sha(3)}:refs/heads/main`],
      ['push', 'bb', `${sha(3)}:refs/heads/main`],
    ]);
    expect(w.remotes.gh?.main).toBe(sha(3));
    expect(w.remotes.bb?.main).toBe(sha(3));
    // The PR remote's trunk was fetched first, then each mirror's, each into its own remote-tracking ref (never FETCH_HEAD).
    expect(lines(git.calls).filter((l) => l.includes('fetch'))).toEqual([
      `git fetch azdo +refs/heads/main:refs/remotes/azdo/main`,
      'git fetch gh +refs/heads/main:refs/remotes/gh/main',
      'git fetch bb +refs/heads/main:refs/remotes/bb/main',
    ]);
    expect(lines(git.calls)).not.toContain('git rev-parse FETCH_HEAD');
    for (const c of git.calls.filter((c) => c.args[0] === 'push' || c.args[0] === 'fetch')) expect(c.env).toMatchObject({ GIT_TERMINAL_PROMPT: '0' });
    everyCall.push(...git.calls);
  });

  it('a mirror already at that commit gets no push, and one already beyond it gets none either', async () => {
    const w = world({ azdo: { main: sha(2) }, gh: { main: sha(2) }, bb: { main: sha(3) } });
    const git = fakeGit(w);
    expect(await followTrunk(git.exec, T, 'azdo', 'main', ['gh', 'bb'])).toEqual([
      { remote: 'gh', state: 'already' },
      { remote: 'bb', state: 'already' },
    ]);
    expect(git.calls.filter((c) => c.args[0] === 'push')).toEqual([]);
    expect(w.remotes.bb?.main).toBe(sha(3));
    everyCall.push(...git.calls);
  });

  it("a mirror whose trunk has diverged is refused: no push to it, and the other mirror still follows", async () => {
    // gh's main is c4 (off c1), azdo's c3 (c1, c2, c3): neither is behind the other.
    const w = world({ azdo: { main: sha(3) }, gh: { main: sha(4) }, bb: { main: sha(2) } });
    const git = fakeGit(w);
    const results = await followTrunk(git.exec, T, 'azdo', 'main', ['gh', 'bb']);
    expect(results).toEqual([{ remote: 'gh', state: 'diverged' }, { remote: 'bb', state: 'pushed' }]);
    expect(git.calls.filter((c) => c.args[0] === 'push').map((c) => c.args[1])).toEqual(['bb']);
    expect(w.remotes.gh?.main).toBe(sha(4));
    everyCall.push(...git.calls);
  });

  it("a failed push is `failed` with git's line; a mirror whose trunk can't be fetched is `failed` and gets no push; the PR remote unreadable fails them all", async () => {
    const w = world({ azdo: { main: sha(3) }, gh: { main: sha(2) }, bb: { main: sha(2) } });
    w.failPush.gh = 'remote: error: GH006: Protected branch update failed';
    w.failFetch.bb = 'fatal: unable to access: Could not resolve host';
    const git = fakeGit(w);
    const results = await followTrunk(git.exec, T, 'azdo', 'main', ['gh', 'bb']);
    expect(results[0]).toEqual({ remote: 'gh', state: 'failed', why: 'remote: error: GH006: Protected branch update failed' });
    expect(results[1]).toMatchObject({ remote: 'bb', state: 'failed' });
    expect(results[1]?.why).toContain('Could not resolve host');
    expect(git.calls.filter((c) => c.args[0] === 'push').map((c) => c.args[1])).toEqual(['gh']);
    everyCall.push(...git.calls);

    const none = fakeGit(world({ gh: { main: sha(2) } }));
    const all = await followTrunk(none.exec, T, 'azdo', 'main', ['gh']);
    expect(all[0]).toMatchObject({ remote: 'gh', state: 'failed' });
    expect(all[0]?.why).toContain("couldn't read azdo's main");
    expect(none.calls.filter((c) => c.args[0] === 'push')).toEqual([]);
  });

  it('builds only the two pushes it spells, and refuses what is not a branch, a sha or a remote name', () => {
    expect(branchPushArgs('gh', 'work-loop/job-1')).toEqual(['push', 'gh', 'refs/heads/work-loop/job-1:refs/heads/work-loop/job-1']);
    expect(trunkPushArgs('gh', sha(3), 'live')).toEqual(['push', 'gh', `${sha(3)}:refs/heads/live`]);
    for (const trunk of ['', '..', 'a..b', '-x', '+main', ':main', 'main/', 'x.lock']) expect(() => trunkPushArgs('gh', sha(3), trunk), trunk).toThrow();
    for (const bad of ['HEAD', '+abc', ':abc', '--force']) expect(() => trunkPushArgs('gh', bad, 'main'), bad).toThrow();
    expect(() => trunkPushArgs('--x', sha(3), 'main')).toThrow();
    expect(() => branchPushArgs('gh', 'main')).toThrow();
    expect(() => branchPushArgs('-f', 'work-loop/job-1')).toThrow();
  });

  it('whyOf takes git\'s first line, skipping the push header, and says a login failure as one', () => {
    expect(whyOf('gh', { code: 1, stdout: '', stderr: 'To https://x/y.git\n ! [rejected] a -> a (non-fast-forward)\n' })).toBe('! [rejected] a -> a (non-fast-forward)');
    expect(whyOf('gh', { code: 1, stdout: '', stderr: '' })).toBe('git exited with code 1');
    expect(whyOf('gh', { code: 128, stdout: '', stderr: "fatal: could not read Username for 'https://github.com': terminal prompts disabled" })).toContain('git has no working login for gh');
  });
});

describe('nothing is ever forced or deleted', () => {
  it('no git call in this file had a force, a delete, a leading + or a refspec starting with :', () => {
    expect(everyCall.length).toBeGreaterThan(8);
    const flags = new Set(['--force', '-f', '--force-with-lease', '--delete', '-d', '--mirror', '--prune']);
    for (const c of everyCall) {
      for (const arg of c.args) {
        expect(flags.has(arg), `${c.args.join(' ')}`).toBe(false);
        expect(arg.startsWith('+') && !arg.startsWith('+refs/heads/'), `${c.args.join(' ')}`).toBe(false);
        if (c.args[0] === 'push') {
          expect(arg.startsWith('+'), c.args.join(' ')).toBe(false);
          expect(arg.startsWith(':'), c.args.join(' ')).toBe(false);
        }
      }
    }
  });

  it("mirrors.ts spells none of them: its source has no force, no delete, no prune and no + or : refspec", () => {
    const source = readFileSync(join(process.cwd(), 'src', 'runner', 'mirrors.ts'), 'utf8');
    expect(source).not.toMatch(/--force|--delete|--mirror|--prune|force-with-lease/);
    expect(source).not.toMatch(/['"`]-[fd]['"`]/);
    // No string or template literal in the code (comments left out) begins with + or :, the start of a forced or deleting refspec.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const literals = code.match(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g) ?? [];
    expect(literals.length).toBeGreaterThan(10);
    for (const lit of literals) expect(/^.[+:]/.test(lit), lit).toBe(false);
    expect(source).not.toMatch(/\bupdate-ref\b|\bbranch -[dD]\b|\bpush\b[^\n]*\s--/);
  });
});

// ---- Real git, bare scratch remotes. ----

describe('with real git', () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' }).toString().trim();
  const tip = (bare: string, branch: string): string => {
    try {
      return git(bare, 'rev-parse', `refs/heads/${branch}`);
    } catch {
      return '';
    }
  };

  /** A work repo with remotes azdo and gh (bare), main at one commit on both. */
  function setup(): { work: string; azdo: string; gh: string } {
    const work = join(dir, 'work');
    const azdo = join(dir, 'azdo.git');
    const gh = join(dir, 'gh.git');
    for (const bare of [azdo, gh]) {
      mkdirSync(bare);
      git(bare, 'init', '--bare', '-b', 'main');
    }
    mkdirSync(work);
    git(work, 'init', '-b', 'main');
    writeFileSync(join(work, 'a.txt'), '1\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-m', 'one');
    git(work, 'remote', 'add', 'azdo', azdo);
    git(work, 'remote', 'add', 'gh', gh);
    git(work, 'push', 'azdo', 'main');
    git(work, 'push', 'gh', 'main');
    return { work, azdo, gh };
  }
  const commit = (work: string, text: string): string => {
    writeFileSync(join(work, 'a.txt'), `${text}\n`);
    git(work, 'commit', '-am', text);
    return git(work, 'rev-parse', 'HEAD');
  };

  it("after a merge seen on azdo, gh's trunk is pushed forward to azdo's: a real fast-forward, then a no-op", async () => {
    const { work, azdo, gh } = setup();
    // The merge happens on the TFS server: here, a commit pushed to azdo alone.
    const merged = commit(work, 'two');
    git(work, 'push', 'azdo', 'main');
    expect(tip(gh, 'main')).not.toBe(merged);

    expect(await followTrunk(realExec, work, 'azdo', 'main', ['gh'])).toEqual([{ remote: 'gh', state: 'pushed' }]);
    expect(tip(gh, 'main')).toBe(merged);
    expect(tip(azdo, 'main')).toBe(merged);
    expect(await followTrunk(realExec, work, 'azdo', 'main', ['gh'])).toEqual([{ remote: 'gh', state: 'already' }]);
  });

  it("a gh whose main has diverged is left exactly as it is", async () => {
    const { work, azdo, gh } = setup();
    // gh gets a commit azdo never had (pushed from another clone), then azdo moves on too.
    const other = join(dir, 'other');
    git(dir, 'clone', gh, 'other');
    writeFileSync(join(other, 'b.txt'), 'gh only\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-m', 'gh only');
    git(other, 'push', 'origin', 'main');
    const ghTip = tip(gh, 'main');
    commit(work, 'two');
    git(work, 'push', 'azdo', 'main');

    expect(await followTrunk(realExec, work, 'azdo', 'main', ['gh'])).toEqual([{ remote: 'gh', state: 'diverged' }]);
    expect(tip(gh, 'main')).toBe(ghTip);
    expect(tip(azdo, 'main')).not.toBe(ghTip);
  });

  it("a job's branch reaches the mirror; a second push of a branch that moved on elsewhere is refused by git and nothing is overwritten", async () => {
    const { work, gh } = setup();
    git(work, 'checkout', '-b', 'work-loop/job-1');
    const first = commit(work, 'job work');
    const w = { worktree: work, branch: 'work-loop/job-1' };
    expect(await mirrorBranch(realExec, w, ['gh'])).toEqual([{ remote: 'gh', ok: true }]);
    expect(tip(gh, 'work-loop/job-1')).toBe(first);
    // Another history under the same branch name lands on gh; ours is not a fast-forward of it.
    const other = join(dir, 'other');
    git(dir, 'clone', gh, 'other');
    git(other, 'checkout', 'work-loop/job-1');
    writeFileSync(join(other, 'c.txt'), 'elsewhere\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-m', 'elsewhere');
    git(other, 'push', 'origin', 'work-loop/job-1');
    const theirs = tip(gh, 'work-loop/job-1');
    commit(work, 'job work, again');
    const [r] = await mirrorBranch(realExec, w, ['gh']);
    expect(r).toMatchObject({ remote: 'gh', ok: false });
    expect(r?.why).toMatch(/rejected|non-fast-forward|fetch first/);
    expect(tip(gh, 'work-loop/job-1')).toBe(theirs);
  });

  it("a mirror that isn't a remote of the checkout is a failed result, not a throw", async () => {
    const { work } = setup();
    git(work, 'checkout', '-b', 'work-loop/job-1');
    commit(work, 'job work');
    const [r] = await mirrorBranch(realExec, { worktree: work, branch: 'work-loop/job-1' }, ['nope']);
    expect(r).toMatchObject({ remote: 'nope', ok: false });
    expect(r?.why).toBeTruthy();
  });
});
