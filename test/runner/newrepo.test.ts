// "New repo…": the local repo with real git in a temp data folder; gh, az and the push faked through Exec.

import { execFileSync } from '../helpers/proc.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type NewRepoSpec, createRemoteQuestion } from '../../src/core/job.js';
import { type Exec, exec as realExec } from '../../src/runner/exec.js';
import { createLocalRepo, newRepoSpec, newRepoTarget, publishRepo } from '../../src/runner/newrepo.js';
import { workRoot } from '../../src/runner/repos.js';

// Real git, a few times per test: slow on Windows.
vi.setConfig({ testTimeout: 30_000 });

/** The commit's author in tests, so they don't lean on the machine's git identity. */
const IDENTITY = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };

let dir: string;
let calls: string[][];
/** What the fake remote calls and push do: fail with this text, if set. */
let failing: { gh?: string; push?: string };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-newrepo-'));
  calls = [];
  failing = {};
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const bare = (): string => join(dir, 'remote.git').replace(/\\/g, '/');

/** az's arguments, however it was run (through cmd.exe on Windows), or null. */
const azArgs = (call: string[]): string[] | null =>
  call[0] === 'az' ? call.slice(1) : call[0] === 'cmd.exe' && call[3] === 'az' ? call.slice(4) : null;

/** Real git, with a test identity; gh and az faked: each makes a local bare repo stand in for the remote. */
const fake: Exec = async (file, args, opts) => {
  const call = [file, ...args];
  calls.push(call);
  const makeBare = (): void => {
    if (!existsSync(bare())) execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare()]);
  };
  if (file === 'gh') {
    if (failing.gh) return { code: 1, stdout: '', stderr: failing.gh };
    makeBare();
    execFileSync('git', ['remote', 'add', 'origin', bare()], { cwd: opts?.cwd });
    return { code: 0, stdout: 'https://github.com/x/y\n', stderr: '' };
  }
  if (azArgs(call)) {
    makeBare();
    return { code: 0, stdout: JSON.stringify({ remoteUrl: bare(), webUrl: 'https://dev.azure.com/x' }), stderr: '' };
  }
  if (file === 'git' && args[0] === 'push' && failing.push) return { code: 1, stdout: '', stderr: failing.push };
  return realExec(file, args, { ...opts, env: { ...(opts?.env ?? process.env), ...IDENTITY } });
};

const remoteCalls = (): string[][] => calls.filter((c) => c[0] === 'gh' || azArgs(c) !== null || (c[0] === 'git' && c[1] === 'push'));
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const reposJson = (): Record<string, unknown> | null =>
  existsSync(join(dir, 'repos.json')) ? (JSON.parse(readFileSync(join(dir, 'repos.json'), 'utf8')) as Record<string, unknown>) : null;

const DEMO: NewRepoSpec = { name: 'demo', host: 'github', owner: 'Wardy-uk', repoKind: 'personal', starter: 'empty' };

describe('making the repo locally', () => {
  it('makes a git repo on main under the work root, with one commit of README, .gitignore and AGENTS.md, and nothing remote', async () => {
    const path = await createLocalRepo(fake, dir, DEMO, 'Build a thing');
    expect(path).toBe(`${workRoot(dir).replace(/\\/g, '/')}/repos/demo`);
    expect(git(path, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(git(path, 'rev-list', '--count', 'HEAD')).toBe('1');
    expect(git(path, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual(['.gitignore', 'AGENTS.md', 'README.md']);
    expect(git(path, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(path, 'AGENTS.md'), 'utf8')).toContain('Build a thing');
    expect(remoteCalls()).toEqual([]);
  });

  it('commits a package.json and a tsconfig.json for Node/TypeScript, and neither for empty', async () => {
    const node = await createLocalRepo(fake, dir, { ...DEMO, name: 'demo-node', starter: 'node' }, 'Build a thing');
    const files = git(node, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n');
    expect(files).toEqual(expect.arrayContaining(['package.json', 'tsconfig.json', 'AGENTS.md', 'README.md', '.gitignore']));
    const pkg = JSON.parse(readFileSync(join(node, 'package.json'), 'utf8')) as { type: string; scripts: Record<string, string> };
    expect(pkg.type).toBe('module');
    expect(Object.keys(pkg.scripts)).toEqual(expect.arrayContaining(['test', 'typecheck']));
    expect((JSON.parse(readFileSync(join(node, 'tsconfig.json'), 'utf8')) as { compilerOptions: { strict: boolean } }).compilerOptions.strict).toBe(true);
    // Nothing installed: installs are network.
    expect(existsSync(join(node, 'node_modules'))).toBe(false);

    const empty = await createLocalRepo(fake, dir, DEMO, 'Build a thing');
    const emptyFiles = git(empty, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n');
    expect(emptyFiles).not.toContain('package.json');
    expect(emptyFiles).not.toContain('tsconfig.json');
    expect(remoteCalls()).toEqual([]);
  });

  it('refuses a name that is not a plain folder name, with a reason, and makes nothing', async () => {
    for (const name of ['../x', '.hidden', 'a b', '', 'a/b', 'a\\b']) {
      await expect(createLocalRepo(fake, dir, { ...DEMO, name }, 'Build a thing'), JSON.stringify(name)).rejects.toThrow(/name/);
      expect(() => newRepoSpec({ ...DEMO, name })).toThrow(/name/);
    }
    expect(readdirSync(dir)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('refuses a folder that is already there, and leaves it as it was', async () => {
    const there = join(workRoot(dir), 'repos', 'demo');
    mkdirSync(there, { recursive: true });
    writeFileSync(join(there, 'mine.txt'), 'keep\n');
    await expect(createLocalRepo(fake, dir, DEMO, 'Build a thing')).rejects.toThrow('already there');
    expect(readdirSync(there)).toEqual(['mine.txt']);
    expect(calls).toEqual([]);
  });

  it('refuses a repo already in repos.json', () => {
    const path = `${workRoot(dir).replace(/\\/g, '/')}/repos/demo`;
    writeFileSync(join(dir, 'repos.json'), JSON.stringify({ [path]: { name: 'demo' } }));
    expect(() => newRepoTarget(dir, 'demo')).toThrow('already in repos.json');
  });

  it('refuses an empty request: it is the repo’s purpose', async () => {
    await expect(createLocalRepo(fake, dir, DEMO, '  ')).rejects.toThrow('what the new repo is for');
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('what the window sends', () => {
  it('takes the two GitHub owners, or an Azure DevOps organisation/project, and the other answers', () => {
    expect(newRepoSpec({ ...DEMO, name: ' demo ' })).toEqual(DEMO);
    expect(newRepoSpec({ ...DEMO, owner: 'PropertyTechnology' }).owner).toBe('PropertyTechnology');
    expect(newRepoSpec({ ...DEMO, host: 'azure-devops', owner: 'nurtur/Bym Project' }).owner).toBe('nurtur/Bym Project');
    expect(() => newRepoSpec({ ...DEMO, owner: 'someone-else' })).toThrow('Wardy-uk or PropertyTechnology');
    for (const owner of ['nurtur', 'nurtur/a&b', 'nurtur/"x"', '/p', 'o/p/q']) {
      expect(() => newRepoSpec({ ...DEMO, host: 'azure-devops', owner }), owner).toThrow('organisation/project');
    }
    expect(() => newRepoSpec({ ...DEMO, repoKind: '' })).toThrow('business repo or a personal one');
    expect(() => newRepoSpec({ ...DEMO, starter: 'python' })).toThrow('starting point');
    expect(() => newRepoSpec(null)).toThrow('name');
  });
});

describe('making the remote on Yes', () => {
  it('asks the GitHub question, makes the repo private with gh, pushes main and adds the entry with the guardrails', async () => {
    expect(createRemoteQuestion(DEMO)).toBe('Create Wardy-uk/demo on GitHub (private) and push main?');
    const spec: NewRepoSpec = { ...DEMO, repoKind: 'business', starter: 'node' };
    const path = await createLocalRepo(fake, dir, spec, 'Build a thing');
    calls = [];
    expect(await publishRepo(fake, dir, spec, path)).toEqual({ name: 'demo', path });
    expect(calls.filter((c) => c[0] === 'gh')).toEqual([['gh', 'repo', 'create', 'Wardy-uk/demo', '--private', '--source', path, '--remote', 'origin']]);
    expect(calls.some((c) => azArgs(c) !== null)).toBe(false);
    expect(git(bare(), 'rev-parse', 'main')).toBe(git(path, 'rev-parse', 'HEAD'));
    expect(reposJson()).toEqual({
      [path]: {
        name: 'demo',
        trunk: 'main',
        protectTrunk: true,
        askOnStartup: true,
        setup: 'npm install',
        commands: { test: 'npm test', typecheck: 'npm run typecheck' },
      },
    });
  });

  it('asks the Azure DevOps question, and Yes runs az repos create in the project, not gh', async () => {
    const spec: NewRepoSpec = { ...DEMO, host: 'azure-devops', owner: 'nurtur/BYM' };
    expect(createRemoteQuestion(spec)).toBe('Create BYM/demo on Azure DevOps and push main?');
    const path = await createLocalRepo(fake, dir, spec, 'Build a thing');
    await publishRepo(fake, dir, spec, path);
    expect(calls.some((c) => c[0] === 'gh')).toBe(false);
    expect(calls.map(azArgs).filter((a) => a !== null)).toEqual([
      ['repos', 'create', '--name', 'demo', '--org', 'https://dev.azure.com/nurtur', '--project', 'BYM', '--detect', 'false', '--output', 'json'],
    ]);
    expect(git(path, 'remote', 'get-url', 'origin')).toBe(bare());
    expect(git(bare(), 'rev-parse', 'main')).toBe(git(path, 'rev-parse', 'HEAD'));
    expect(reposJson()).toEqual({ [path]: { name: 'demo', trunk: 'main', protectTrunk: false, askOnStartup: false } });
  });

  it('after a failed push, a retry skips the remote already made and adds the entry once', async () => {
    const path = await createLocalRepo(fake, dir, DEMO, 'Build a thing');
    failing.push = 'push refused';
    await expect(publishRepo(fake, dir, DEMO, path)).rejects.toThrow('push refused');
    expect(reposJson()).toBeNull();
    failing = {};
    await publishRepo(fake, dir, DEMO, path);
    expect(calls.filter((c) => c[0] === 'gh')).toHaveLength(1);
    expect(Object.keys(reposJson() ?? {})).toEqual([path]);
    await publishRepo(fake, dir, DEMO, path);
    expect(Object.keys(reposJson() ?? {})).toEqual([path]);
  });
});
