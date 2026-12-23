// gatherCheck per repo (MR5): real git, a job folder holding one worktree per repo. Each repo's diff is measured in its own
// worktree against its own base commit and limits, the handover files are read from the job folder, and each repo's `test`
// command is read for itself. A single-repo job's check is pinned beside it: the same shape as before, with nothing added.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_JOB_LIMITS, DEFAULT_LIMITS, type SizeLimits, jobBreachesOf, limitsOf } from '../../src/core/size.js';
import { exec } from '../../src/runner/exec.js';
import { type MultiCheck, gatherCheck } from '../../src/runner/handover.js';
import type { Workspace } from '../../src/store/store.js';
import { execFileSync } from '../helpers/proc.mjs';

vi.setConfig({ testTimeout: 60_000 });

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'work-loop-gather-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd }).toString().trim();

/** A repo with one commit; `<root>/job/<name>` is its worktree on a job branch, at that commit. */
function workTree(name: string): Workspace {
  const path = join(root, 'main', name);
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  git(path, 'config', 'user.email', 'test@example.invalid');
  git(path, 'config', 'user.name', 'Test');
  git(path, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(path, 'README.md'), `${name}\n`);
  git(path, 'add', '.');
  git(path, 'commit', '-q', '-m', 'start');
  const baseCommit = git(path, 'rev-parse', 'HEAD');
  const worktree = join(root, 'job', name);
  mkdirSync(join(root, 'job'), { recursive: true });
  git(path, 'worktree', 'add', '-q', '-b', 'work-loop/j', worktree, baseCommit);
  return { jobId: 'j', worktree, branch: 'work-loop/j', baseBranch: 'main', baseCommit };
}

const write = (w: Workspace, rel: string, lines: number): void => {
  mkdirSync(join(w.worktree, rel, '..'), { recursive: true });
  writeFileSync(join(w.worktree, rel), `${Array.from({ length: lines }, (_, i) => `line ${i}`).join('\n')}\n`);
};

/** The job folder's `.work-loop/`, as the step's own working folder holds it. */
function handover(file: string, text: string): Workspace {
  const dir = join(root, 'job', '.work-loop');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), text);
  return { jobId: 'j', worktree: join(root, 'job'), branch: 'work-loop/j', baseBranch: 'main', baseCommit: 'unused' };
}

function multi(api: Workspace, web: Workspace, over: Partial<{ api: SizeLimits; web: SizeLimits; apiTest: string | null; webTest: string | null }> = {}): MultiCheck {
  return {
    repos: [
      { name: 'api', w: api, limits: over.api ?? DEFAULT_LIMITS, testCommand: over.apiTest === undefined ? 'npm test' : over.apiTest },
      { name: 'web', w: web, limits: over.web ?? DEFAULT_LIMITS, testCommand: over.webTest === undefined ? null : over.webTest },
    ],
    job: DEFAULT_JOB_LIMITS,
  };
}

describe('a multi-repo build is measured in each repo, against that repo', () => {
  it('a migration file in repo B breaches for B only', async () => {
    const api = workTree('api');
    const web = workTree('web');
    write(api, 'src/a.ts', 3);
    write(web, 'db/migrations/0042.sql', 2);
    const folder = handover('summary.md', '# x');
    const check = await gatherCheck(exec, 'build', folder, DEFAULT_LIMITS, multi(api, web));
    expect(check.hasChanges).toBe(true);
    const job = check.size?.job;
    expect(job?.parts.map((p) => [p.repo, p.measure.files, p.measure.lines])).toEqual([['api', 1, 3], ['web', 1, 2]]);
    expect(jobBreachesOf(job!).map((b) => [b.limit, b.repo, b.paths])).toEqual([['neverSmall', 'web', ['db/migrations/0042.sql']]]);
    // The whole job's measure is the sum, and the primary's limits stand for `limits`.
    expect(check.size?.measure).toMatchObject({ files: 2, lines: 5, estimated: false });
    expect(check.size?.limits).toEqual(DEFAULT_LIMITS);
  });

  it("only one repo changing is a change, and the untouched repo measures nothing", async () => {
    const api = workTree('api');
    const web = workTree('web');
    write(web, 'src/b.ts', 4);
    const check = await gatherCheck(exec, 'fix', handover('summary.md', '# x'), DEFAULT_LIMITS, multi(api, web));
    expect(check.hasChanges).toBe(true);
    expect(check.size?.job?.parts.map((p) => p.measure.files)).toEqual([0, 1]);
  });

  it('no change in any repo is no change, with no measure', async () => {
    const check = await gatherCheck(exec, 'build', handover('summary.md', '# x'), DEFAULT_LIMITS, multi(workTree('api'), workTree('web')));
    expect(check.hasChanges).toBe(false);
    expect(check.size).toBeNull();
    expect(check.repoTests).toHaveLength(2);
  });

  it('two repos within their own limits but over 12 files together breach as the whole job', async () => {
    const api = workTree('api');
    const web = workTree('web');
    for (let i = 0; i < 7; i += 1) {
      write(api, `src/f${i}.ts`, 1);
      write(web, `src/f${i}.ts`, 1);
    }
    const roomy = limitsOf({ small: { files: 8, lines: 200 } }) as SizeLimits;
    const check = await gatherCheck(exec, 'build', handover('summary.md', '# x'), roomy, multi(api, web, { api: roomy, web: roomy }));
    expect(jobBreachesOf(check.size!.job!)).toEqual([{ limit: 'files', measure: 14, max: 12, paths: [], wholeJob: true }]);
  });

  it('a repo with no test command is "not run" for itself, and the other repo keeps its command', async () => {
    const api = workTree('api');
    const web = workTree('web');
    write(api, 'src/a.ts', 1);
    const check = await gatherCheck(exec, 'build', handover('summary.md', '# x'), DEFAULT_LIMITS, multi(api, web));
    expect(check.repoTests).toEqual([{ repo: 'api', command: 'npm test' }, { repo: 'web', command: null }]);
  });
});

describe('the brief and the plan are split by repo', () => {
  it("a plan's files go to the repo they name, and a repo the job lacks is a stray", async () => {
    const api = workTree('api');
    const web = workTree('web');
    const folder = handover('plan.md', '# Plan\n\n## Files\n- src/a.ts (~10 lines)\n- web:db/migrations/1.sql (~5 lines)\n- billing:src/x.ts (~5 lines)\n');
    const check = await gatherCheck(exec, 'plan', folder, DEFAULT_LIMITS, multi(api, web));
    expect(check.planExists).toBe(true);
    const job = check.size!.job!;
    expect(job.parts.map((p) => [p.repo, p.measure.files, p.measure.lines])).toEqual([['api', 1, 10], ['web', 1, 5]]);
    expect(job.strays).toMatchObject({ repos: ['billing'], paths: ['billing:src/x.ts'], files: 1, lines: 5 });
    expect(jobBreachesOf(job).map((b) => [b.limit, b.repo ?? null, b.wholeJob ?? false])).toEqual([['neverSmall', 'web', false], ['repos', null, true]]);
  });

  it("understand's brief is measured the same way", async () => {
    const api = workTree('api');
    const web = workTree('web');
    const folder = handover('brief.md', 'Title: t\nOutcome: change\nVisible change: no\n\n## Files\n- src/a.ts\n- web:src/b.ts\n');
    const check = await gatherCheck(exec, 'understand', folder, DEFAULT_LIMITS, multi(api, web));
    expect(check.size?.job?.parts.map((p) => p.measure.files)).toEqual([1, 1]);
    expect(check.size?.job?.strays.repos).toEqual([]);
  });
});

describe('a single-repo job is checked exactly as before', () => {
  it('a build gives hasChanges and one measure, with no job part and no repo tests', async () => {
    const api = workTree('api');
    write(api, 'src/a.ts', 3);
    write(api, 'db/0001.sql', 1);
    const check = await gatherCheck(exec, 'build', api, DEFAULT_LIMITS);
    expect(check).toEqual({ hasChanges: true, size: { measure: expect.objectContaining({ files: 2, lines: 4, neverSmall: ['db/0001.sql'], otherRepos: [] }), limits: DEFAULT_LIMITS } });
    expect(Object.keys(check)).toEqual(['hasChanges', 'size']);
    expect(Object.keys(check.size ?? {})).toEqual(['measure', 'limits']);
  });

  it("a plan's list is one measure, and a repo it names breaches repos with the old words", async () => {
    const folder = handover('plan.md', '## Files\n- src/a.ts (~10 lines)\n- billing:src/x.ts (~5 lines)\n');
    const check = await gatherCheck(exec, 'plan', folder, DEFAULT_LIMITS);
    expect(Object.keys(check.size ?? {})).toEqual(['measure', 'limits']);
    expect(check.size?.measure).toMatchObject({ files: 2, lines: 15, estimated: true, otherRepos: ['billing:src/x.ts'] });
  });

  it('an empty multi (no repos) is a single-repo check too', async () => {
    const api = workTree('api');
    write(api, 'src/a.ts', 1);
    const alone = await gatherCheck(exec, 'build', api, DEFAULT_LIMITS, { repos: [], job: DEFAULT_JOB_LIMITS });
    expect(alone).toEqual(await gatherCheck(exec, 'build', api, DEFAULT_LIMITS));
  });
});
