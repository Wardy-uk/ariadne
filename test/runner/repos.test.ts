import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkRecipe } from '../../src/core/deploy.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import {
  addRepoEntry,
  cloneRepo,
  cloneTarget,
  deployModeOf,
  isRepoCommandWithEnv,
  loadRepoConfig,
  prRemoteOf,
  readKnownRepos,
  recipeOf,
  registerRepo,
  rememberProduct,
  remoteUrlOf,
  repoList,
  repoNameOf,
  reposForProduct,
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
    const repo = await cloneRepo(exec, dir, 'https://github.com/someone/tally.git', 'personal');
    expect(calls).toEqual([['git', 'clone', '-c', 'core.longpaths=true', '--', 'https://github.com/someone/tally.git', repo.path]]);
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
    const repo = await cloneRepo(ok, dir, 'https://dev.azure.com/o/p/_git/leadpro-admin', 'business', parent);
    expect(repo).toEqual({ name: 'leadpro-admin', path: `${parent}/leadpro-admin` });
    expect(reposJson()[repo.path]).toEqual({ name: 'leadpro-admin', protectTrunk: true, askOnStartup: true });
  });

  it('registers a checkout already there, at the top of its repo, once', async () => {
    const folder = join(dir, 'leadpro-admin');
    mkdirSync(folder);
    const top: Exec = async (_file, _args, opts) => ({ code: 0, stdout: String(opts?.cwd ?? '').replace(/\\/g, '/'), stderr: '' });
    const repo = await registerRepo(top, dir, folder, 'business');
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
    const repo = await cloneRepo(ok, dir, TFS, 'business');
    expect(repo).toMatchObject({ name: 'Members-Hub', prRemote: 'origin' });
    expect(entry(repo.path)).toEqual({ name: 'Members-Hub', protectTrunk: true, askOnStartup: true, prRemote: 'origin' });
    expect(tfsAddedLine(repo)).toBe(
      "Its remote is on TFS, so its PRs open through TFS's create-PR page (prRemote: origin). Pushing uses your own git login to TFS.",
    );
    // A TFS served only on http clones too.
    const http = await cloneRepo(ok, dir, 'http://tfs:8080/tfs/Coll/Proj/_git/Leads', 'business');
    expect(entry(http.path)['prRemote']).toBe('origin');
  });

  it('a clone from GitHub or cloud Azure DevOps has no prRemote, and its message is as before', async () => {
    const ok: Exec = async () => ({ code: 0, stdout: '', stderr: '' });
    for (const url of ['https://github.com/someone/tally.git', 'https://dev.azure.com/o/p/_git/leadpro']) {
      const repo = await cloneRepo(ok, dir, url, 'personal');
      expect(repo).toEqual({ name: repo.name, path: repo.path });
      expect(entry(repo.path)).not.toHaveProperty('prRemote');
      expect(tfsAddedLine(repo)).toBeNull();
    }
    // Plain http is still refused for anything but TFS.
    await expect(cloneRepo(ok, dir, 'http://github.com/someone/x.git', 'personal')).rejects.toThrow('https or ssh clone URL');
  });

  it('a checkout already there whose origin is on TFS gets "prRemote": "origin"', async () => {
    const folder = checkout('members-hub', { origin: TFS });
    const repo = await registerRepo(realExec, dir, folder, 'business');
    expect(repo).toMatchObject({ prRemote: 'origin' });
    expect(entry(repo.path)['prRemote']).toBe('origin');
    expect(tfsAddedLine(repo)).toContain('prRemote: origin');
  });

  it('a checkout on GitHub has no prRemote, and its message is as before', async () => {
    const folder = checkout('neuro', { origin: 'https://github.com/Wardy-uk/neuro.git' });
    const repo = await registerRepo(realExec, dir, folder, 'personal');
    expect(repo).toEqual({ name: 'neuro', path: repo.path });
    expect(entry(repo.path)).toEqual({ name: 'neuro', protectTrunk: false, askOnStartup: false });
    expect(tfsAddedLine(repo)).toBeNull();
  });

  it("names a TFS remote that isn't origin (NOVA's azdo), and sets nothing", async () => {
    const folder = checkout('nova', { origin: 'https://github.com/Wardy-uk/NOVA.git', azdo: 'https://nickw@tfs.example.com/BYM2020/Core/_git/N.O.V.A' });
    const repo = await registerRepo(realExec, dir, folder, 'business');
    expect(repo).toMatchObject({ otherTfsRemote: 'azdo' });
    expect(entry(repo.path)).not.toHaveProperty('prRemote');
    expect(tfsAddedLine(repo)).toContain('add "prRemote": "azdo" to its entry in repos.json');
  });

  it("reads a remote's URL as configured when insteadOf points it somewhere else", async () => {
    const folder = checkout('mirrored', { origin: TFS });
    execFileSync('git', ['config', `url.${join(dir, 'elsewhere.git').replace(/\\/g, '/')}.insteadOf`, TFS], { cwd: folder });
    expect(await remoteUrlOf(realExec, folder, 'origin')).toBe(TFS);
    await expect(remoteUrlOf(realExec, folder, 'nope')).rejects.toThrow('the repo has no remote "nope"');
    await expect(remoteUrlOf(realExec, folder, '--upload-pack=x')).rejects.toThrow(`"--upload-pack=x" isn't a git remote's name`);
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
