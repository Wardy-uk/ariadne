import { execFileSync } from '../helpers/proc.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shortPathOf } from '../helpers/shortpath.js';
import { checkRecipe } from '../../src/core/deploy.js';
import { GIT_LOGIN_LEAD, problemText } from '../../src/core/gitlogin.js';
import { type Exec, type ExecResult, exec as realExec } from '../../src/runner/exec.js';
import {
  type AddedRepo,
  type RepoCheckFailed,
  addRepoEntry,
  cloneRepo,
  cloneTarget,
  deployModeOf,
  fetchTrunk,
  isCheckFailed,
  isRepoCommandWithEnv,
  loadRepoConfig,
  prRemoteOf,
  readKnownRepos,
  recipeOf,
  registerRepo,
  rememberProduct,
  remoteUrlOf,
  repoList,
  realKey,
  repoKey,
  repoNameOf,
  reposForProduct,
  resolveTrunk,
  tfsAddedLine,
  watchRepos,
  workRoot,
} from '../../src/runner/repos.js';

// fs.watch on Windows can be slow to report.
vi.setConfig({ testTimeout: 20_000 });

let dir: string;
/** Watches a test started, closed after it even if it fails, so none keeps the run alive. */
const closers: (() => void)[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-repos-'));
});

afterEach(() => {
  for (const close of closers.splice(0)) close();
  rmSync(dir, { recursive: true, force: true });
});

/** The result of an add that went through; fails the test, saying why, when the repo wasn't added. */
function added(result: AddedRepo | RepoCheckFailed): AddedRepo {
  if (isCheckFailed(result)) throw new Error(`not added: ${result.check.kind}`);
  return result;
}

const reposJson = (): Record<string, { products?: string[]; protectTrunk?: boolean; askOnStartup?: boolean; name?: string }> =>
  JSON.parse(readFileSync(join(dir, 'repos.json'), 'utf8')) as Record<string, { products?: string[] }>;

describe('deploying after a merge', () => {
  it('a missing deployAfterMerge is card for a business repo (guardrails on, or not set) and off for a personal one', () => {
    expect(deployModeOf({})).toBe('card');
    expect(deployModeOf({ protectTrunk: true, askOnStartup: true })).toBe('card');
    expect(deployModeOf({ protectTrunk: false, askOnStartup: false })).toBe('off');
    expect(deployModeOf({ protectTrunk: false, deployAfterMerge: 'auto' })).toBe('auto');
    expect(deployModeOf({ deployAfterMerge: 'off' })).toBe('off');
    expect(() => deployModeOf({ deployAfterMerge: 'sometimes' as never })).toThrow('deployAfterMerge in repos.json is "sometimes"');
  });

  it("reads main's recipe shape, checked: none is null, and anything wrong refuses the deploy rather than skipping a step", () => {
    expect(recipeOf({})).toBeNull();
    const ariadne = {
      deployedSha: { command: 'git rev-parse HEAD' },
      steps: [
        { name: 'fast-forward', type: 'ff-trunk' as const },
        { name: 'restart', type: 'restart-self' as const },
      ],
    };
    expect(recipeOf({ deploy: ariadne })).toEqual(ariadne);
    const neuro = JSON.parse(readFileSync('test/fixtures/neuro-deploy.json', 'utf8')) as never;
    expect(recipeOf({ deploy: neuro })).toEqual(neuro);
    expect(() => recipeOf({ deploy: { ...ariadne, steps: [{ name: 'x', type: 'reboot' }] } as never })).toThrow('step x has an unknown type (reboot)');
    expect(() => recipeOf({ deploy: [{ type: 'ff-trunk' }] as never })).toThrow('deploy should be an object with deployedSha and steps');
    expect(() => recipeOf({ deploy: { ...ariadne, steps: [...ariadne.steps].reverse() } })).toThrow('it must be the last step');
  });

  it('names a repo by its name in repos.json, or its folder', () => {
    expect(repoNameOf('C:/Users/NickW/Claude/work-loop', { name: 'ariadne' })).toBe('ariadne');
    expect(repoNameOf('C:/Users/NickW/Claude/nuero/', {})).toBe('nuero');
  });
});

describe('repos by product', () => {
  it('finds the repos that serve a product, and remembers a new one once', () => {
    writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/r/hub': { name: 'hub', products: ['Members Hub'] }, 'C:/r/ndc': {} }));
    expect(reposForProduct(dir, 'members hub')).toEqual([{ name: 'hub', path: 'C:/r/hub' }]);
    rememberProduct(dir, 'C:/r/ndc', 'Nurtur Direct Communications');
    rememberProduct(dir, 'C:/r/ndc', 'Nurtur Direct Communications');
    expect(reposJson()['C:/r/ndc']?.products).toEqual(['Nurtur Direct Communications']);
    expect(reposForProduct(dir, 'Nurtur Direct Communications').map((r) => r.name)).toEqual(['ndc']);
  });

  it('does not add a repo that is not in repos.json when remembering', () => {
    writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/r/hub': {} }));
    rememberProduct(dir, 'C:/r/other', 'Yomdel');
    expect(Object.keys(reposJson())).toEqual(['C:/r/hub']);
  });
});

describe('adding a repo', () => {
  it('refuses to replace an entry that is already there', () => {
    addRepoEntry(dir, 'C:\\r\\hub', { name: 'hub' });
    expect(() => addRepoEntry(dir, 'C:/r/hub', { name: 'other' })).toThrow('already in repos.json');
    expect(reposJson()).toEqual({ 'C:/r/hub': { name: 'hub' } });
  });

  it('names the clone from its URL and puts it under the work root', () => {
    const root = workRoot(dir).replace(/\\/g, '/');
    expect(cloneTarget(dir, 'https://dev.azure.com/org/project/_git/Members-Hub')).toEqual({ name: 'Members-Hub', path: `${root}/repos/Members-Hub` });
    expect(cloneTarget(dir, 'git@github.com:someone/neuro.git').name).toBe('neuro');
    expect(() => cloneTarget(dir, 'git@github.com:')).toThrow("can't tell the repo's name");
  });

  it('clones with git, the URL after --, and adds the entry with the guardrails for its kind', async () => {
    const calls: string[][] = [];
    const exec: Exec = async (file, args) => {
      calls.push([file, ...args]);
      return { code: 0, stdout: '', stderr: '' };
    };
    const repo = added(await cloneRepo(exec, dir, 'https://github.com/someone/tally.git', 'personal'));
    // The clone, then the check of its remote (the trunk it names is recorded).
    expect(calls).toEqual([
      ['git', 'clone', '-c', 'core.longpaths=true', '--', 'https://github.com/someone/tally.git', repo.path],
      ['git', 'ls-remote', '--symref', 'origin', 'HEAD'],
    ]);
    expect(reposJson()[repo.path]).toEqual({ name: 'tally', protectTrunk: false, askOnStartup: false });
  });

  it('refuses anything but an https or ssh URL, without running git', async () => {
    let ran = false;
    const exec: Exec = async () => {
      ran = true;
      return { code: 0, stdout: '', stderr: '' };
    };
    await expect(cloneRepo(exec, dir, '--upload-pack=evil', 'business')).rejects.toThrow('https or ssh clone URL');
    await expect(cloneRepo(exec, dir, 'C:/some/folder', 'business')).rejects.toThrow('https or ssh clone URL');
    expect(ran).toBe(false);
  });
});

describe('a folder Nick chooses', () => {
  const ok: Exec = async () => ({ code: 0, stdout: '', stderr: '' });

  it('clones into the folder Nick chose, by the name in the URL', async () => {
    const parent = join(dir, 'Claude').replace(/\\/g, '/');
    mkdirSync(parent);
    const repo = added(await cloneRepo(ok, dir, 'https://dev.azure.com/o/p/_git/leadpro-admin', 'business', parent));
    expect(repo).toEqual({ name: 'leadpro-admin', path: `${parent}/leadpro-admin` });
    expect(reposJson()[repo.path]).toEqual({ name: 'leadpro-admin', protectTrunk: true, askOnStartup: true });
  });

  it('registers a checkout already there, at the top of its repo, once', async () => {
    const folder = join(dir, 'leadpro-admin');
    mkdirSync(folder);
    const top: Exec = async (_file, _args, opts) => ({ code: 0, stdout: String(opts?.cwd ?? '').replace(/\\/g, '/'), stderr: '' });
    const repo = added(await registerRepo(top, dir, folder, 'business'));
    expect(repo.name).toBe('leadpro-admin');
    expect(reposJson()[repo.path]).toEqual({ name: 'leadpro-admin', protectTrunk: true, askOnStartup: true });
    await expect(registerRepo(top, dir, folder, 'business')).rejects.toThrow('already in repos.json');
  });

  it('refuses a folder that is not the top of a git checkout', async () => {
    const folder = join(dir, 'notes');
    mkdirSync(folder);
    const notGit: Exec = async () => ({ code: 128, stdout: '', stderr: 'fatal: not a git repository' });
    await expect(registerRepo(notGit, dir, folder, 'personal')).rejects.toThrow("isn't the top of a git checkout");
    const inside: Exec = async () => ({ code: 0, stdout: dir.replace(/\\/g, '/'), stderr: '' });
    await expect(registerRepo(inside, dir, folder, 'personal')).rejects.toThrow("isn't the top of a git checkout");
  });
});

describe('Add a repo on an on-premises TFS (check 3)', () => {
  const TFS = 'https://nickw@tfs.example.com/Coll/Proj/_git/Members-Hub';
  const entry = (path: string): Record<string, unknown> => (reposJson() as Record<string, Record<string, unknown>>)[path] ?? {};

  /** A real checkout with these remotes. */
  function checkout(name: string, remotes: Record<string, string>): string {
    const folder = join(dir, name);
    execFileSync('git', ['init', '-q', '-b', 'main', folder]);
    for (const [remote, url] of Object.entries(remotes)) execFileSync('git', ['remote', 'add', remote, url], { cwd: folder });
    return folder;
  }

  it('a clone from a TFS URL gets "prRemote": "origin", and its message says its PRs go through TFS', async () => {
    const ok: Exec = async () => ({ code: 0, stdout: '', stderr: '' });
    const repo = added(await cloneRepo(ok, dir, TFS, 'business'));
    expect(repo).toMatchObject({ name: 'Members-Hub', prRemote: 'origin' });
    expect(entry(repo.path)).toEqual({ name: 'Members-Hub', protectTrunk: true, askOnStartup: true, prRemote: 'origin' });
    expect(tfsAddedLine(repo)).toBe(
      "Its remote is on TFS, so its PRs open through TFS's create-PR page (prRemote: origin). Pushing uses your own git login to TFS.",
    );
    // A TFS served only on http clones too.
    const http = added(await cloneRepo(ok, dir, 'http://tfs:8080/tfs/Coll/Proj/_git/Leads', 'business'));
    expect(entry(http.path)['prRemote']).toBe('origin');
  });

  it('a clone from GitHub or cloud Azure DevOps has no prRemote, and its message is as before', async () => {
    const ok: Exec = async () => ({ code: 0, stdout: '', stderr: '' });
    for (const url of ['https://github.com/someone/tally.git', 'https://dev.azure.com/o/p/_git/leadpro']) {
      const repo = added(await cloneRepo(ok, dir, url, 'personal'));
      expect(repo).toEqual({ name: repo.name, path: repo.path });
      expect(entry(repo.path)).not.toHaveProperty('prRemote');
      expect(tfsAddedLine(repo)).toBeNull();
    }
    // Plain http is still refused for anything but TFS.
    await expect(cloneRepo(ok, dir, 'http://github.com/someone/x.git', 'personal')).rejects.toThrow('https or ssh clone URL');
  });

  // The checkouts are real, so the remotes' URLs are read for real; the remote itself never is (no network in a test).
  const answers = (stdout = ''): Exec => (file, args, opts) =>
    file === 'git' && args[0] === 'ls-remote' ? Promise.resolve({ code: 0, stdout, stderr: '' }) : realExec(file, args, opts);

  it('a checkout already there whose origin is on TFS gets "prRemote": "origin"', async () => {
    const folder = checkout('members-hub', { origin: TFS });
    const repo = added(await registerRepo(answers(), dir, folder, 'business'));
    expect(repo).toMatchObject({ prRemote: 'origin' });
    expect(entry(repo.path)['prRemote']).toBe('origin');
    expect(tfsAddedLine(repo)).toContain('prRemote: origin');
  });

  it('a checkout on GitHub has no prRemote, and its message is as before', async () => {
    const folder = checkout('neuro', { origin: 'https://github.com/Wardy-uk/neuro.git' });
    const repo = added(await registerRepo(answers(), dir, folder, 'personal'));
    expect(repo).toEqual({ name: 'neuro', path: repo.path });
    expect(entry(repo.path)).toEqual({ name: 'neuro', protectTrunk: false, askOnStartup: false });
    expect(tfsAddedLine(repo)).toBeNull();
  });

  it("names a TFS remote that isn't origin (NOVA's azdo), and sets nothing", async () => {
    const folder = checkout('nova', { origin: 'https://github.com/Wardy-uk/NOVA.git', azdo: 'https://nickw@tfs.example.com/BYM2020/Core/_git/N.O.V.A' });
    const repo = added(await registerRepo(answers(), dir, folder, 'business'));
    expect(repo).toMatchObject({ otherTfsRemote: 'azdo' });
    expect(entry(repo.path)).not.toHaveProperty('prRemote');
    expect(tfsAddedLine(repo)).toContain('add "prRemote": "azdo" to its entry in repos.json');
  });

  // GitHub's windows-latest runner has its temp folder under C:\Users\RUNNER~1: git answers with the long form of a
  // checkout's top, so a folder given in its 8.3 short form must still be found to be that top.
  describe('a folder given as its 8.3 short name (Windows)', () => {
    const shortOf = (folder: string): string | null => shortPathOf(folder);

    it('a checkout at the top of its repo is added, under the path as given', async ({ skip }) => {
      const folder = checkout('members-hub', { origin: TFS });
      const short = shortOf(folder);
      if (short === null) return skip();
      expect(short.toLowerCase()).not.toBe(folder.toLowerCase());
      const repo = added(await registerRepo(answers(), dir, short, 'business'));
      expect(repo).toMatchObject({ name: 'members-hub', prRemote: 'origin' });
      expect(repo.path.toLowerCase()).toBe(short.replace(/\\/g, '/').toLowerCase());
    });

    it('a checkout with no remote is still found to be the top, and adds nothing for its missing remote', async ({ skip }) => {
      const folder = checkout('bare', {});
      const short = shortOf(folder);
      if (short === null) return skip();
      const result = await registerRepo(realExec, dir, short, 'business');
      if (!isCheckFailed(result)) throw new Error('it was added');
      expect(result.check.kind).toBe('no-remote');
    });

    it("a subfolder of a checkout, in either form, is still not the top", async ({ skip }) => {
      const folder = checkout('members-hub', { origin: TFS });
      mkdirSync(join(folder, 'src'));
      const short = shortOf(folder);
      if (short === null) return skip();
      await expect(registerRepo(answers(), dir, join(short, 'src'), 'business')).rejects.toThrow("isn't the top of a git checkout");
      await expect(registerRepo(answers(), dir, join(folder, 'src'), 'business')).rejects.toThrow("isn't the top of a git checkout");
    });

    it('realKey gives one key for a folder whatever form it is given in, and keeps a path that is not there as repoKey has it', () => {
      const folder = checkout('members-hub', { origin: TFS });
      expect(realKey(folder)).toBe(realKey(join(folder, '.')));
      const short = shortOf(folder);
      if (short !== null) expect(realKey(short)).toBe(realKey(folder));
      const missing = join(dir, 'not-there');
      expect(realKey(missing)).toBe(repoKey(missing));
    });
  });

  it("reads a remote's URL as configured when insteadOf points it somewhere else", async () => {
    const folder = checkout('mirrored', { origin: TFS });
    execFileSync('git', ['config', `url.${join(dir, 'elsewhere.git').replace(/\\/g, '/')}.insteadOf`, TFS], { cwd: folder });
    expect(await remoteUrlOf(realExec, folder, 'origin')).toBe(TFS);
    await expect(remoteUrlOf(realExec, folder, 'nope')).rejects.toThrow('the repo has no remote "nope"');
    await expect(remoteUrlOf(realExec, folder, '--upload-pack=x')).rejects.toThrow(`"--upload-pack=x" isn't a git remote's name`);
  });
});

/** A git that answers from a script, never the network: what each call was, and the answer to each kind. */
interface Call {
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

function fakeGit(answers: { url?: string; lsRemote?: ExecResult; fetch?: ExecResult; clone?: ExecResult | null; version?: string } = {}): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
  const exec: Exec = async (_file, args, opts) => {
    calls.push({ args, ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}), ...(opts?.env ? { env: opts.env } : {}) });
    const [sub, second] = args;
    if (sub === '--version') return ok(answers.version ?? 'git version 2.47.1.windows.2\n');
    if (sub === 'rev-parse' && second === '--show-toplevel') return ok(String(opts?.cwd ?? '').replace(/\\/g, '/'));
    if (sub === 'remote' && second === 'get-url') return ok(answers.url ?? 'https://tfs.example.test/tfs/Coll/Proj/_git/Leads');
    if (sub === 'remote') return ok('origin\n');
    if (sub === 'config') return ok();
    if (sub === 'ls-remote') return answers.lsRemote ?? ok('ref: refs/heads/main\tHEAD\nabc\tHEAD\n');
    if (sub === 'fetch') return answers.fetch ?? ok();
    if (sub === 'clone') return answers.clone ?? ok();
    return ok('abc123');
  };
  return { exec, calls };
}

const AUTH_FAILED: ExecResult = { code: 128, stdout: '', stderr: "fatal: Authentication failed for 'https://tfs.example.test/tfs/Coll/Proj/_git/Leads/'\n" };
const NO_HOST: ExecResult = { code: 128, stdout: '', stderr: "fatal: unable to access 'https://tfs.example.test/tfs/Coll/Proj/_git/Leads/': Could not resolve host: tfs.example.test\n" };
const lsRemoteOf = (...args: string[][]): string[][] => args.filter((a) => a[0] === 'ls-remote');

describe("a remote's login is checked when a repo is added", () => {
  const folder = (name = 'leads'): string => {
    const path = join(dir, name);
    mkdirSync(path);
    return path;
  };
  const entries = (): string[] => {
    const read = readKnownRepos(dir);
    return 'repos' in read ? read.repos.map((r) => r.path) : [];
  };

  it("doesn't add a repo whose remote rejects the login: the result carries the steps' remote and the folder (checks 1, 12)", async () => {
    const path = folder();
    const git = fakeGit({ lsRemote: AUTH_FAILED });
    const result = await registerRepo(git.exec, dir, path, 'business');
    if (!isCheckFailed(result)) throw new Error('it was added');
    expect(result.check).toEqual({ kind: 'login', url: 'https://tfs.example.test/tfs/Coll/Proj/_git/Leads', remote: 'origin', gitVersion: '2.47.1' });
    expect(result).toMatchObject({ added: false, name: 'leads', path: path.replace(/\\/g, '/') });
    expect(entries()).toEqual([]);
    expect(existsSync(join(dir, 'repos.json'))).toBe(false);
  });

  it("Check again, with the login now saved, adds it with its trunk and the kind's guardrails (check 5)", async () => {
    const path = folder();
    const first = await registerRepo(fakeGit({ lsRemote: AUTH_FAILED }).exec, dir, path, 'business');
    expect(isCheckFailed(first)).toBe(true);
    const again = added(await registerRepo(fakeGit({ lsRemote: { code: 0, stdout: 'ref: refs/heads/main\tHEAD\nabc123\tHEAD\n', stderr: '' } }).exec, dir, path, 'business'));
    expect(again).toMatchObject({ name: 'leads', trunk: 'main', prRemote: 'origin' });
    expect(reposJson()[again.path]).toEqual({ name: 'leads', protectTrunk: true, askOnStartup: true, prRemote: 'origin', trunk: 'main' });
  });

  it('a personal repo gets its own guardrails and the trunk it was found with', async () => {
    const path = folder('tally');
    const repo = added(await registerRepo(fakeGit({ url: 'https://github.com/someone/tally.git', lsRemote: { code: 0, stdout: 'ref: refs/heads/live\tHEAD\n', stderr: '' } }).exec, dir, path, 'personal'));
    expect(reposJson()[repo.path]).toEqual({ name: 'tally', protectTrunk: false, askOnStartup: false, trunk: 'live' });
  });

  it("a remote that can't be reached adds nothing and says what it is, not the login steps (check 6)", async () => {
    const result = await registerRepo(fakeGit({ lsRemote: NO_HOST }).exec, dir, folder(), 'business');
    if (!isCheckFailed(result)) throw new Error('it was added');
    expect(result.check.kind).toBe('unreachable');
    const text = problemText(result.check, result.name);
    expect(text).toContain("can't reach https://tfs.example.test");
    expect(text).toContain('Could not resolve host');
    expect(text).not.toContain(GIT_LOGIN_LEAD);
    expect(text).not.toContain('credential.');
    expect(entries()).toEqual([]);
  });

  it('a checkout with no remote at all adds nothing and says so, not the login steps (check 6)', async () => {
    const path = join(dir, 'bare');
    execFileSync('git', ['init', '-q', '-b', 'main', path]);
    const result = await registerRepo(realExec, dir, path, 'business');
    if (!isCheckFailed(result)) throw new Error('it was added');
    expect(result.check.kind).toBe('no-remote');
    const text = problemText(result.check, result.name);
    expect(text).toContain('has no remote origin');
    expect(text).not.toContain(GIT_LOGIN_LEAD);
    expect(entries()).toEqual([]);
  });

  it('a remote that answers but names no HEAD is added with no trunk, and a job on it still says set trunk (check 7)', async () => {
    const path = folder();
    const git = fakeGit({ lsRemote: { code: 0, stdout: '', stderr: '' } });
    const repo = added(await registerRepo(git.exec, dir, path, 'business'));
    expect(repo).not.toHaveProperty('trunk');
    expect(reposJson()[repo.path]).not.toHaveProperty('trunk');
    await expect(resolveTrunk(git.exec, repo.path, {})).rejects.toThrow('set "trunk"');
  });

  it('asks in the repo folder with prompts off, in the background (check 10)', async () => {
    const path = folder();
    const git = fakeGit();
    await registerRepo(git.exec, dir, path, 'business');
    const asks = git.calls.filter((c) => c.args[0] === 'ls-remote');
    expect(asks).toHaveLength(1);
    expect(asks[0]?.args).toEqual(['ls-remote', '--symref', 'origin', 'HEAD']);
    expect(asks[0]?.cwd).toBe(path.replace(/\\/g, '/'));
    expect(asks[0]?.env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
  });

  it('a login refusal reads git --version: below 2.46 the steps say to update Git first, and the repo is still not added', async () => {
    const old = await registerRepo(fakeGit({ lsRemote: AUTH_FAILED, version: 'git version 2.45.1.windows.1\n' }).exec, dir, folder('old'), 'business');
    if (!isCheckFailed(old)) throw new Error('it was added');
    expect(old.check).toMatchObject({ kind: 'login', gitVersion: '2.45.1' });
    expect(problemText(old.check, old.name)).toContain('Update Git for Windows first');
    expect(entries()).toEqual([]);

    const current = await registerRepo(fakeGit({ lsRemote: AUTH_FAILED, version: 'git version 2.47.1.windows.2\n' }).exec, dir, folder('new'), 'business');
    if (!isCheckFailed(current)) throw new Error('it was added');
    expect(problemText(current.check, current.name)).not.toContain('Update Git');
    expect(problemText(current.check, current.name)).toContain('proactiveAuth basic');
  });

  it("an old git doesn't stop a repo whose login works: the version only matters once the login is refused", async () => {
    const git = fakeGit({ version: 'git version 2.40.0.windows.1\n' });
    added(await registerRepo(git.exec, dir, folder('fine'), 'business'));
    expect(git.calls.filter((c) => c.args[0] === '--version')).toHaveLength(0);
  });

  it("a job's trunk or fetch refused on authentication says to update an old git too", async () => {
    const git = fakeGit({ lsRemote: AUTH_FAILED, fetch: AUTH_FAILED, version: 'git version 2.44.0.windows.1\n' });
    await expect(resolveTrunk(git.exec, dir, {})).rejects.toThrow('Update Git for Windows first');
    await expect(fetchTrunk(git.exec, dir, 'main')).rejects.toThrow('Update Git for Windows first');
  });

  it("a clone refused on its login adds nothing and gives the steps for the URL, where a terminal can open (check 11)", async () => {
    const url = 'https://alice@tfs.example.test/tfs/Coll/Proj/_git/Leads';
    const git = fakeGit({ clone: AUTH_FAILED });
    const result = await cloneRepo(git.exec, dir, url, 'business');
    if (!isCheckFailed(result)) throw new Error('it was added');
    expect(result.check).toMatchObject({ kind: 'login', url, onUrl: true });
    expect(result.name).toBe('Leads');
    // No folder was cloned into, so the terminal opens where the clone would have gone, or in the data folder.
    expect(existsSync(result.path)).toBe(true);
    const text = problemText(result.check, result.name);
    expect(text).toContain('git ls-remote --symref https://tfs.example.test/tfs/Coll/Proj/_git/Leads HEAD');
    expect(text).toContain('credential.https://tfs.example.test.provider generic');
    expect(text).not.toContain('alice');
    expect(entries()).toEqual([]);
  });

  it("a clone that fails for another reason throws git's own words", async () => {
    const git = fakeGit({ clone: { code: 128, stdout: '', stderr: "fatal: repository 'https://tfs.example.test/x' not found\n" } });
    await expect(cloneRepo(git.exec, dir, 'https://tfs.example.test/Coll/_git/Leads', 'business')).rejects.toThrow('git clone failed: fatal: repository');
  });

  it('a clone that succeeds records the trunk its remote names, but one whose check then fails is not added', async () => {
    const ok = added(await cloneRepo(fakeGit().exec, dir, 'https://tfs.example.test/Coll/_git/Leads', 'business'));
    expect(reposJson()[ok.path]).toMatchObject({ trunk: 'main' });
    const failed = await cloneRepo(fakeGit({ lsRemote: AUTH_FAILED }).exec, dir, 'https://tfs.example.test/Coll/_git/Other', 'business');
    expect(isCheckFailed(failed)).toBe(true);
    expect(entries()).toEqual([ok.path]);
  });
});

describe("a job's trunk and fetch name git's login, not the trunk (checks 8, 9, 10)", () => {
  const REPO = 'C:/r/leads';

  it('resolveTrunk on an authentication failure says it is git\'s login, with the host and the steps, never "set trunk"', async () => {
    const git = fakeGit({ lsRemote: AUTH_FAILED });
    const message = await resolveTrunk(git.exec, REPO, { name: 'leads' }).then(
      () => '',
      (err: Error) => err.message,
    );
    expect(message.startsWith(GIT_LOGIN_LEAD)).toBe(true);
    expect(message).toContain('https://tfs.example.test (the remote of leads)');
    expect(message).toContain('git config --global credential.https://tfs.example.test.provider generic');
    expect(message).toContain('git ls-remote --symref origin HEAD');
    expect(message).toContain('Code (read & write)');
    expect(message).not.toContain('set "trunk"');
    expect(message).not.toMatch(/extraheader/i);
  });

  it('resolveTrunk on any other failure says the remote can\'t be reached, with git\'s words and none of the steps', async () => {
    const message = await resolveTrunk(fakeGit({ lsRemote: NO_HOST }).exec, REPO, {}).then(
      () => '',
      (err: Error) => err.message,
    );
    expect(message).toContain("can't reach the remote origin of C:/r/leads");
    expect(message).toContain('Could not resolve host');
    expect(message).not.toContain(GIT_LOGIN_LEAD);
    expect(message).not.toContain('credential.');
    expect(message).not.toContain('set "trunk"');
  });

  it('resolveTrunk on a remote that answers with no HEAD still says set trunk', async () => {
    const git = fakeGit({ lsRemote: { code: 0, stdout: '', stderr: '' } });
    await expect(resolveTrunk(git.exec, REPO, {})).rejects.toThrow(`can't find the trunk of ${REPO}: set "trunk" for it in repos.json`);
  });

  it('a configured trunk runs no git at all, and one found is the branch HEAD names', async () => {
    const git = fakeGit({ lsRemote: AUTH_FAILED });
    expect(await resolveTrunk(git.exec, REPO, { trunk: 'live' })).toBe('live');
    expect(git.calls).toEqual([]);
    expect(await resolveTrunk(fakeGit().exec, REPO, {})).toBe('main');
  });

  it("resolveTrunk names the repo's other remote's login when prRemote points there, in that remote's own steps", async () => {
    const git = fakeGit({ lsRemote: AUTH_FAILED, url: 'http://other.test:8080/tfs/Coll/_git/Hub' });
    const message = await resolveTrunk(git.exec, REPO, { name: 'hub' }, 'azdo').then(
      () => '',
      (err: Error) => err.message,
    );
    expect(message).toContain('credential.http://other.test:8080.provider generic');
    expect(message).toContain('git ls-remote --symref azdo HEAD');
    expect(message).not.toContain('tfs.example.test');
  });

  it('fetchTrunk failing on authentication gives the same login message', async () => {
    const git = fakeGit({ fetch: { code: 128, stdout: '', stderr: "fatal: could not read Username for 'https://tfs.example.test': terminal prompts disabled\n" } });
    const message = await fetchTrunk(git.exec, REPO, 'main').then(
      () => '',
      (err: Error) => err.message,
    );
    expect(message.startsWith(GIT_LOGIN_LEAD)).toBe(true);
    expect(message).toContain('git ls-remote --symref origin HEAD');
    expect(message).not.toContain('set "trunk"');
  });

  it('fetchTrunk failing for any other reason keeps its old message', async () => {
    const git = fakeGit({ fetch: { code: 128, stdout: '', stderr: "fatal: couldn't find remote ref refs/heads/gone\n" } });
    await expect(fetchTrunk(git.exec, REPO, 'gone')).rejects.toThrow("git fetch failed: fatal: couldn't find remote ref refs/heads/gone");
  });

  const REF_RACE_LOST: ExecResult = { code: 1, stdout: '', stderr: 'From https://github.com/example/repo\n   51096251..62bd11c6  live       -> origin/live\nerror: fetching ref refs/remotes/origin/live failed: incorrect old value provided\n' };

  it('fetchTrunk tries again when another git process updated the same ref at the same moment', async () => {
    const git = fakeGit();
    let fetches = 0;
    const racing: Exec = async (file, args, opts) => {
      if (args[0] === 'fetch' && ++fetches < 3) return REF_RACE_LOST;
      return git.exec(file, args, opts);
    };
    expect(await fetchTrunk(racing, REPO, 'live')).toBe('abc123');
    expect(fetches).toBe(3);
  });

  it('fetchTrunk gives up, with git\'s message, when the ref stays contended', async () => {
    const git = fakeGit({ fetch: REF_RACE_LOST });
    await expect(fetchTrunk(git.exec, REPO, 'live')).rejects.toThrow('git fetch failed: From https://github.com/example/repo');
    expect(git.calls.filter((c) => c.args[0] === 'fetch')).toHaveLength(4);
  });

  it('fetchTrunk does not try again for a failure that is not a lost race', async () => {
    const git = fakeGit({ fetch: { code: 128, stdout: '', stderr: "fatal: couldn't find remote ref refs/heads/gone\n" } });
    await expect(fetchTrunk(git.exec, REPO, 'gone')).rejects.toThrow('git fetch failed');
    expect(git.calls.filter((c) => c.args[0] === 'fetch')).toHaveLength(1);
  });

  it('fetchTrunk fetches into the trunk ref and answers its commit', async () => {
    const git = fakeGit();
    expect(await fetchTrunk(git.exec, REPO, 'main')).toBe('abc123');
    expect(git.calls.find((c) => c.args[0] === 'fetch')?.args).toEqual(['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
  });

  it('asks with prompts off, in the repo, for the trunk and the fetch alike (check 10)', async () => {
    const git = fakeGit();
    await resolveTrunk(git.exec, REPO, {});
    await fetchTrunk(git.exec, REPO, 'main');
    for (const sub of ['ls-remote', 'fetch']) {
      const call = git.calls.find((c) => c.args[0] === sub);
      expect(call?.cwd, sub).toBe(REPO);
      expect(call?.env, sub).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' });
    }
    expect(lsRemoteOf(...git.calls.map((c) => c.args))).toHaveLength(1);
  });
});

describe('prRemote in repos.json', () => {
  it('is origin when missing, and refuses anything but a plain name', () => {
    expect(prRemoteOf({})).toBe('origin');
    expect(prRemoteOf({ prRemote: 'azdo' })).toBe('azdo');
    expect(() => prRemoteOf({ prRemote: '--upload-pack=x' })).toThrow('prRemote in repos.json is "--upload-pack=x"');
    expect(() => prRemoteOf({ prRemote: 'C:/x' })).toThrow('prRemote in repos.json');
  });
});

describe('watching repos.json', () => {
  const file = (): string => join(dir, 'repos.json');
  const start = (): { calls: () => number; close: () => void } => {
    let calls = 0;
    const close = watchRepos(dir, () => calls++);
    closers.push(close);
    return { calls: () => calls, close };
  };
  const waitForCall = (calls: () => number, moreThan: number): Promise<void> =>
    vi.waitFor(() => expect(calls()).toBeGreaterThan(moreThan), { timeout: 5_000, interval: 50 });
  const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const watches = (): number => process.getActiveResourcesInfo().filter((r) => r === 'FSEventWrap').length;

  it('calls back when a new entry is written to repos.json', async () => {
    writeFileSync(file(), JSON.stringify({ 'C:/r/hub': {} }));
    const w = start();
    writeFileSync(file(), JSON.stringify({ 'C:/r/hub': {}, 'C:/r/tally': { name: 'tally' } }));
    await waitForCall(w.calls, 0);
  });

  it('calls back when repos.json is replaced by a rename, as editors save, and again on the next edit', async () => {
    writeFileSync(file(), JSON.stringify({ 'C:/r/hub': {} }));
    const w = start();
    writeFileSync(`${file()}.tmp`, JSON.stringify({ 'C:/r/hub': {}, 'C:/r/tally': {} }));
    renameSync(`${file()}.tmp`, file());
    await waitForCall(w.calls, 0);
    // Let the rename's events settle, so the next call can only come from the next edit.
    await pause(300);
    const before = w.calls();
    writeFileSync(file(), JSON.stringify({ 'C:/r/hub': {} }));
    await waitForCall(w.calls, before);
  });

  it('calls back when repos.json did not exist when the watch started and is then created', async () => {
    const w = start();
    writeFileSync(file(), JSON.stringify({ 'C:/r/hub': {} }));
    await waitForCall(w.calls, 0);
  });

  it('ignores the other files in the data folder', async () => {
    const w = start();
    writeFileSync(join(dir, 'jobs.sqlite'), 'x');
    writeFileSync(join(dir, 'control.json'), '{}');
    writeFileSync(join(dir, 'repos.json.tmp'), '{}');
    await pause(500);
    expect(w.calls()).toBe(0);
    // The watch was running all along: repos.json itself still calls back.
    writeFileSync(file(), '{}');
    await waitForCall(w.calls, 0);
  });

  it('stops once closed, and leaves no watch open', async () => {
    // Counted while this watch is open: an earlier test's watch may still be closing (a handle closes asynchronously).
    const w = start();
    const open = watches();
    expect(open).toBeGreaterThan(0);
    w.close();
    w.close();
    writeFileSync(file(), JSON.stringify({ 'C:/r/hub': {} }));
    await pause(500);
    expect(w.calls()).toBe(0);
    await vi.waitFor(() => expect(watches()).toBeLessThan(open), { timeout: 2_000, interval: 50 });
  });

  it('gives a no-op close for a folder that is not there', () => {
    const close = watchRepos(join(dir, 'missing'), () => {});
    expect(() => close()).not.toThrow();
  });
});

describe('reading repos.json for the window', () => {
  const file = (): string => join(dir, 'repos.json');

  it('gives no repos when there is no repos.json', () => {
    expect(readKnownRepos(dir)).toEqual({ repos: [] });
  });

  it('returns a file that does not parse as an error, without throwing, and the repos once it is fixed', () => {
    writeFileSync(file(), '{ "C:/r/hub": { "name": "hub" ');
    const broken = readKnownRepos(dir);
    expect(broken).toEqual({ error: expect.stringMatching(/^repos\.json doesn't parse: /) as string });
    writeFileSync(file(), JSON.stringify({ 'C:/r/hub': { name: 'hub' } }));
    expect(readKnownRepos(dir)).toEqual({ repos: [{ name: 'hub', path: 'C:/r/hub' }] });
  });

  it('returns JSON that is not an object of repos as an error', () => {
    for (const text of ['null', '[]', '"hub"', '3']) {
      writeFileSync(file(), text);
      expect('error' in readKnownRepos(dir), text).toBe(true);
    }
  });

  it('returns an entry that is not an object, or a name that is not a string, as an error naming the entry', () => {
    for (const entry of [null, [], 'hub', 3, { name: 3 }, { name: { first: 'hub' } }]) {
      writeFileSync(file(), JSON.stringify({ 'C:/r/hub': {}, 'C:/r/tally': entry }));
      const read = readKnownRepos(dir);
      expect(read, JSON.stringify(entry)).toEqual({ error: expect.stringContaining('the entry for C:/r/tally') as string });
    }
  });

  it('keeps the last list that parsed while repos.json is broken, and clears the error on the next good save', () => {
    const list = repoList(dir);
    writeFileSync(file(), JSON.stringify({ 'C:/r/hub': { name: 'hub' } }));
    expect(list()).toEqual({ repos: [{ name: 'hub', path: 'C:/r/hub' }], error: null });
    writeFileSync(file(), '{ "C:/r/hub": ');
    const broken = list();
    expect(broken.repos).toEqual([{ name: 'hub', path: 'C:/r/hub' }]);
    expect(broken.error).toMatch(/^repos\.json doesn't parse: /);
    writeFileSync(file(), JSON.stringify({ 'C:/r/hub': { name: 'hub' }, 'C:/r/tally': {} }));
    expect(list()).toEqual({
      repos: [
        { name: 'hub', path: 'C:/r/hub' },
        { name: 'tally', path: 'C:/r/tally' },
      ],
      error: null,
    });
  });
});

describe('a repo command with variables set before it', () => {
  const commands = { test: 'bash scripts/pidev/quick-test.sh abc123..HEAD', testFile: 'node backend/scripts/run-tests.js' };

  it('is the repo command, with plain assignments before it and plain arguments after', () => {
    for (const command of [
      'WALL_REPORT=1 node backend/scripts/run-tests.js backend/x.test.js',
      'WALL_REPORT=1 DEBUG=wall node backend/scripts/run-tests.js backend/a.test.js backend/b.test.js',
      'CI=true bash scripts/pidev/quick-test.sh abc123..HEAD',
      'TZ=Europe/London node backend/scripts/run-tests.js',
    ]) {
      expect(isRepoCommandWithEnv(command, commands), command).toBe(true);
    }
  });

  it('is not anything else: no assignment, another program, an operator, a quote, a substitution, a redirect', () => {
    for (const command of [
      'node backend/scripts/run-tests.js backend/x.test.js',
      'WALL_REPORT=1 node backend/scripts/other.js',
      'WALL_REPORT=1 bash -c rm node backend/scripts/run-tests.js x',
      'WALL_REPORT=1 node backend/scripts/run-tests.js x; rm -rf y',
      'WALL_REPORT=1 node backend/scripts/run-tests.js x && rm -rf y',
      'WALL_REPORT=1 node backend/scripts/run-tests.js x | sh',
      'WALL_REPORT=1 node backend/scripts/run-tests.js "$(rm -rf y)"',
      'WALL_REPORT=$(rm -rf y) node backend/scripts/run-tests.js x',
      'WALL_REPORT=1 node backend/scripts/run-tests.js x > out.txt',
      'WALL_REPORT=1 node backend/scripts/run-tests.jsx',
      'DEBUG=wall:* node backend/scripts/run-tests.js x',
    ]) {
      expect(isRepoCommandWithEnv(command, commands), command).toBe(false);
    }
  });

  it('is never let through with a variable that changes what a program loads', () => {
    for (const name of ['NODE_OPTIONS', 'PATH', 'LD_PRELOAD', 'BASH_ENV', 'PYTHONPATH', 'GIT_DIR', 'npm_config_script_shell']) {
      expect(isRepoCommandWithEnv(`${name}=x node backend/scripts/run-tests.js a.test.js`, commands), name).toBe(false);
    }
  });
});

describe('a deploy recipe in repos.json', () => {
  const recipe = JSON.parse(readFileSync('test/fixtures/neuro-deploy.json', 'utf8')) as unknown;

  it('still reads: readKnownRepos and loadRepoConfig take an entry with deploy', () => {
    writeFileSync(join(dir, 'repos.json'), JSON.stringify({ 'C:/r/neuro': { name: 'neuro', trunk: 'live', deploy: recipe }, 'C:/r/hub': {} }));
    expect(readKnownRepos(dir)).toEqual({ repos: [{ name: 'neuro', path: 'C:/r/neuro' }, { name: 'hub', path: 'C:/r/hub' }] });
    expect(loadRepoConfig(dir, 'C:/r/neuro').deploy).toEqual(recipe);
  });

  // Nick's own repos.json, on his machine only: neuro's recipe there is the fixture the when tests run against.
  const liveData = join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'work-loop');
  const live = join(liveData, 'repos.json');
  const liveNeuro = (): string | undefined =>
    existsSync(live) ? Object.keys(JSON.parse(readFileSync(live, 'utf8')) as object).find((k) => k.toLowerCase() === 'c:/users/nickw/claude/nuero') : undefined;

  it.skipIf(liveNeuro() === undefined)("the live repos.json has neuro's recipe, identical to the fixture, and still reads", () => {
    expect('error' in readKnownRepos(liveData)).toBe(false);
    const all = JSON.parse(readFileSync(live, 'utf8')) as Record<string, { deploy?: unknown }>;
    expect(all[liveNeuro() as string]?.deploy).toEqual(recipe);
    expect(checkRecipe(all[liveNeuro() as string]?.deploy)).toBeNull();
  });
});
