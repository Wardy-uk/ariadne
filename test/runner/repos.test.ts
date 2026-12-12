import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Exec } from '../../src/runner/exec.js';
import { addRepoEntry, cloneRepo, cloneTarget, isRepoCommandWithEnv, registerRepo, rememberProduct, reposForProduct, workRoot } from '../../src/runner/repos.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-repos-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const reposJson = (): Record<string, { products?: string[]; protectTrunk?: boolean; askOnStartup?: boolean; name?: string }> =>
  JSON.parse(readFileSync(join(dir, 'repos.json'), 'utf8')) as Record<string, { products?: string[] }>;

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
