// Merge from ARIADNE, the pure rules: when Merge is enabled, why it isn't otherwise, when Merge when checks pass is on
// offer, and the one question before a merge.

import { describe, expect, it } from 'vitest';
import { type Job, type PrChecks, type PrMerge, createJob, isGitHubPr, prNumberOf } from '../../src/core/job.js';
import { checksPending, followLine, mergeBlock, mergeGivesUp, mergeQuestion } from '../../src/core/merge.js';

const AT = '2026-12-12T10:00:00.000Z';
const PR = 'https://github.com/Wardy-uk/work-loop/pull/20';
const checks = (over: Partial<PrChecks> = {}): PrChecks => ({ total: 3, passed: 3, pending: [], failed: [], ...over });
const read = (over: Partial<PrMerge> = {}): PrMerge => ({ state: 'mergeable', files: [], at: AT, pr: 'open', checks: checks(), ...over });

/** A job at its open PR with nothing on it, last read as `prMerge`. */
const atPr = (prMerge: PrMerge | null = read(), over: Partial<Job> = {}): Job => ({
  ...createJob({ id: 'job-1', request: 'Merge from ARIADNE', kind: 'build', repoPath: 'C:/r/work-loop', baseBranch: 'main' }, AT),
  stage: 'pr',
  prUrl: PR,
  prMerge,
  ...over,
});

describe('Merge is enabled only when safe (check 1)', () => {
  it('for an open GitHub PR, read mergeable, whose required checks all passed', () => {
    expect(mergeBlock(atPr())).toBeNull();
    expect(checksPending(atPr())).toBe(false);
  });

  it('with no required checks at all (a repo with no CI): 0 of 0 counts as passed', () => {
    expect(mergeBlock(atPr(read({ checks: { total: 0, passed: 0, pending: [], failed: [] } })))).toBeNull();
  });

  it('a skipped check counted as passed by the read is passed here too', () => {
    expect(mergeBlock(atPr(read({ checks: checks({ total: 2, passed: 2 }) })))).toBeNull();
  });
});

describe('otherwise disabled, with the reason in words (check 2)', () => {
  it('checks running: "CI running (2 of 3 checks)", finished of required, with Merge when checks pass on offer', () => {
    const j = atPr(read({ checks: checks({ passed: 2, pending: ['test'] }) }));
    expect(mergeBlock(j)).toBe('CI running (2 of 3 checks)');
    expect(checksPending(j)).toBe(true);
    expect(mergeGivesUp(j)).toBeNull();
  });

  it('a failed required check: "CI failed: <check>", and how many more', () => {
    expect(mergeBlock(atPr(read({ checks: checks({ passed: 2, failed: ['typecheck'] }) })))).toBe('CI failed: typecheck');
    const two = atPr(read({ checks: checks({ passed: 0, failed: ['test', 'lint'], pending: ['build'] }) }));
    expect(mergeBlock(two)).toBe('CI failed: test (+1 more)');
    // A failure outranks checks still running: nothing to wait for.
    expect(checksPending(two)).toBe(false);
    expect(mergeGivesUp(two)).toBe('CI failed: test (+1 more)');
  });

  it('a conflict: "Conflicts with <trunk>: Bring up to date first"', () => {
    const j = atPr(read({ state: 'conflicts', files: ['a.ts'] }), { baseBranch: 'develop' });
    expect(mergeBlock(j)).toBe('Conflicts with develop: Bring up to date first');
    expect(checksPending(j)).toBe(false);
    expect(mergeGivesUp(j)).toBe('Conflicts with develop: Bring up to date first');
  });

  it('not read yet, read before Merge came, unknown, a draft, closed or merged: each says why, never blank', () => {
    const cases: [Job, string][] = [
      [atPr(null), 'Reading the PR…'],
      [atPr({ state: 'mergeable', files: [], at: AT }), 'Reading the PR…'],
      [atPr(read({ state: 'unknown' })), 'GitHub is still working out whether it can merge'],
      [atPr(read({ pr: 'draft' })), 'Draft PR: mark it ready on GitHub first'],
      [atPr(read({ pr: 'closed' })), 'The PR is closed on GitHub'],
      [atPr(read({ pr: 'merged' })), 'The PR is already merged on GitHub'],
      [atPr(read({ checks: null })), "Couldn't read the PR's checks: refresh to read them again"],
      [atPr(read(), { merging: { at: AT } }), 'Merging…'],
      [atPr(read(), { step: 'update', running: true }), 'update is on the job: wait for it to end'],
      [atPr(read(), { stage: 'done' }), 'No PR is open'],
      [atPr(read(), { prUrl: null }), 'No PR is open'],
    ];
    for (const [job, why] of cases) {
      expect(mergeBlock(job)).toBe(why);
      expect(checksPending(job)).toBe(false);
    }
  });

  it('a PR not on GitHub never merges from ARIADNE', () => {
    expect(mergeBlock(atPr(read(), { prUrl: 'https://dev.azure.com/org/proj/_git/repo/pullrequest/7' }))).toBe(
      'Only a GitHub PR merges from ARIADNE: open it on its own page',
    );
    expect(isGitHubPr(PR)).toBe(true);
    expect(isGitHubPr('https://dev.azure.com/org/proj/_git/repo/pullrequest/7')).toBe(false);
    expect(isGitHubPr('http://tfs.nurtur.local/tfs/Coll/_git/ca/pullrequest/3')).toBe(false);
  });
});

describe('the one confirmation names the PR, the trunk and what follows (check 5)', () => {
  const ask = (follow: Parameters<typeof mergeQuestion>[0]['follow'], whenChecksPass = false) => mergeQuestion({ prUrl: PR, trunk: 'main', follow, whenChecksPass });

  it('restart-self: "then restart ARIADNE"', () => {
    expect(ask({ mode: 'auto', repo: 'work-loop', restart: true })).toBe('Merge PR #20 into main, then restart ARIADNE?');
    // A deploy that asks first says so.
    expect(ask({ mode: 'card', repo: 'work-loop', restart: true })).toBe('Merge PR #20 into main, then ask whether to restart ARIADNE?');
  });

  it('auto: "then deploy <repo>"; card: "then ask whether to deploy <repo>"', () => {
    expect(ask({ mode: 'auto', repo: 'neuro', restart: false })).toBe('Merge PR #20 into main, then deploy neuro?');
    expect(ask({ mode: 'card', repo: 'neuro', restart: false })).toBe('Merge PR #20 into main, then ask whether to deploy neuro?');
  });

  it('off, or no recipe: nothing is deployed', () => {
    expect(ask({ mode: 'none', repo: 'neuro', restart: false })).toBe('Merge PR #20 into main? Nothing is deployed after.');
    expect(followLine({ mode: 'none', repo: 'neuro', restart: false })).toBeNull();
  });

  it('Merge when checks pass asks the same way, once', () => {
    expect(ask({ mode: 'auto', repo: 'neuro', restart: false }, true)).toBe('Merge PR #20 into main once its checks pass, then deploy neuro?');
  });

  it('reads the PR number from GitHub and Azure DevOps links, or says "this PR"', () => {
    expect(prNumberOf(PR)).toBe(20);
    expect(prNumberOf(`${PR}/files`)).toBe(20);
    expect(prNumberOf('https://dev.azure.com/org/proj/_git/repo/pullrequest/4821?_a=files')).toBe(4821);
    expect(prNumberOf('https://github.com/Wardy-uk/work-loop')).toBeNull();
    expect(mergeQuestion({ prUrl: 'https://github.com/x/y', trunk: 'main', follow: { mode: 'none', repo: 'y', restart: false } })).toBe(
      'Merge this PR into main? Nothing is deployed after.',
    );
  });
});
