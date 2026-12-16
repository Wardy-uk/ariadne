// Every step may read the known repos (Read rules, never --add-dir) and edit none of them.

import { describe, expect, it } from 'vitest';
import type { ClaudeStep } from '../../src/core/machine.js';
import { repoReadRules, stepPermissions } from '../../src/runner/permissions.js';

const REPOS = ['C:\\r\\nuero', 'C:\\r\\ariadne'];
const STEPS: ClaudeStep[] = ['build', 'review', 'plan', 'fix', 'update', 'recheck', 'understand', 'plan-phase'];

const permissionsFor = (step: ClaudeStep, readRepos: string[] | undefined = REPOS, jobWorktree = 'C:/d/work/jobs/job-1') =>
  stepPermissions(step, { jobWorktree, commands: { test: 'npm test' }, protectedTrunks: null, request: 'Fix ND-1', readRepos });

describe('every step reads the known repos', () => {
  for (const step of STEPS) {
    it(`gives ${step} a Read allow and an Edit deny for each repo, and no extra folder`, () => {
      const p = permissionsFor(step);
      expect(p.allow).toEqual(expect.arrayContaining(['Read(//c/r/nuero/**)', 'Read(//c/r/ariadne/**)']));
      expect(p.deny).toEqual(expect.arrayContaining(['Edit(//c/r/nuero/**)', 'Edit(//c/r/ariadne/**)']));
      expect(JSON.stringify(p)).not.toMatch(/additionalDirectories|add-dir/i);
    });
  }

  it('gives a repo that holds the step\'s own worktree no Edit deny, as for understand', () => {
    for (const step of STEPS) {
      const p = permissionsFor(step, ['C:/d', 'C:/r/nuero'], 'C:/d/work/jobs/job-1');
      expect(p.allow).toContain('Read(//c/d/**)');
      expect(p.deny).not.toContain('Edit(//c/d/**)');
      expect(p.deny).toContain('Edit(//c/r/nuero/**)');
    }
  });

  it('still denies the reviewers the job worktree, and keeps their guard', () => {
    for (const step of ['review', 'recheck'] as const) {
      const p = permissionsFor(step);
      expect(p.deny).toEqual(expect.arrayContaining(['Read(//c/d/work/jobs/job-1/**)', 'Edit(//c/d/work/jobs/job-1/**)']));
      expect(p.blockReadsOutsideWorkingDirectories).toBe(true);
      expect(p.allow).not.toContain('Bash');
    }
  });

  it('adds nothing when no repo is known', () => {
    expect(repoReadRules({ jobWorktree: 'C:/w/job-1' })).toEqual({ allow: [], deny: [] });
    for (const step of STEPS) expect(permissionsFor(step, []).deny.filter((r) => r.startsWith('Edit(') && !r.includes('/work/jobs/job-1/'))).toEqual([]);
  });
});
