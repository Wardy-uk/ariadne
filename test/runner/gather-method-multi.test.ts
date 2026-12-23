// gatherCheck for the method's multi-repo rules (D41, MR6): understand's `## Repos` and a multi-repo review's contract check,
// read from the handover files in the step's folder. A single-repo job's check is pinned beside each: the same keys as before.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exec } from '../../src/runner/exec.js';
import { type MethodRepos, gatherCheck } from '../../src/runner/handover.js';
import type { Workspace } from '../../src/store/store.js';

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'work-loop-gather-method-'));
  mkdirSync(join(folder, '.work-loop'));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const w = (): Workspace => ({ jobId: 'job-1', worktree: folder, branch: 'work-loop/job-1', baseBranch: 'main', baseCommit: 'abc1234' });
const write = (name: string, text: string): void => writeFileSync(join(folder, '.work-loop', name), text);
const names = (job: string[] | null): MethodRepos => ({ known: ['alpha', 'beta'], job });
const brief = (repos: string): string => `Title: t\nSummary: s\nOutcome: change\nWhy: w\n\n${repos}\n\n## Files\n\n- alpha:src/a.ts (~3 lines)\n\nVisible change: no\n`;

describe("understand's ## Repos in the check", () => {
  it('is left out when the brief has none, so a single-repo check keeps exactly its keys', async () => {
    write('brief.md', brief(''));
    write('done-when.md', '1. x');
    const withNames = await gatherCheck(exec, 'understand', w(), null, null, names(null));
    const without = await gatherCheck(exec, 'understand', w());
    expect(withNames).toEqual(without);
    expect('reposError' in withNames).toBe(false);
  });

  it('is left out when it reads', async () => {
    write('brief.md', brief('## Repos\n\n- alpha (primary): the app\n- beta (extra, after: alpha): the api'));
    expect('reposError' in (await gatherCheck(exec, 'understand', w(), null, null, names(null)))).toBe(false);
  });

  it('names an unknown repo in reposError', async () => {
    write('brief.md', brief('## Repos\n\n- alpha (primary)\n- gamma (extra, after: alpha)'));
    const check = await gatherCheck(exec, 'understand', w(), null, null, names(null));
    expect(check.reposError).toContain('names "gamma", which is not a repo ARIADNE knows (it knows: alpha, beta)');
  });

  it('reads nothing of ## Repos when the runner passed no repo names (a caller that never asked)', async () => {
    write('brief.md', brief('## Repos\n\n- gamma (primary)'));
    expect('reposError' in (await gatherCheck(exec, 'understand', w()))).toBe(false);
  });
});

describe("a multi-repo review's contract check in the check", () => {
  const findings = (body: string): string => `# Findings\n\n${body}\n\nTests: \`npm test\` 3 passed\nOpen findings: 1\n`;
  const finding = '## 1. beta renders the wrong field (open)\nRepo: beta\nWhere: src/b.ts:3\n';
  const check = '## Contract check\n- the plan field: alpha a.ts:1 (changes it); beta b.ts:3 (uses it): mismatch, finding 1\n';

  it('carries the check for a multi-repo job, with a problem when there is none', async () => {
    write('findings.md', findings(finding));
    expect((await gatherCheck(exec, 'review', w(), null, null, names(['alpha', 'beta']))).contract).toEqual({
      present: false,
      problem: expect.stringContaining('no "## Contract check"'),
    });
    write('findings.md', findings(`${finding}\n${check}`));
    const ok = await gatherCheck(exec, 'recheck', w(), null, null, names(['alpha', 'beta']));
    expect(ok.contract).toEqual({ present: true, problem: null });
    expect(ok).toMatchObject({ findingsExists: true, openFindings: 1 });
  });

  it('says a mismatch with no finding is a problem', async () => {
    write('findings.md', findings(check));
    expect((await gatherCheck(exec, 'review', w(), null, null, names(['alpha', 'beta']))).contract?.problem).toContain('no open finding');
  });

  it('has no contract key for a single-repo job, whatever findings.md says', async () => {
    write('findings.md', findings(`${finding}\n${check}`));
    for (const n of [null, names(null)]) {
      const c = await gatherCheck(exec, 'review', w(), null, null, n);
      expect(Object.keys(c).sort()).toEqual(['findingsExists', 'findingsText', 'openFindings']);
    }
  });
});
