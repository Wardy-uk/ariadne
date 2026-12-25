// MR8 on the board: a job across repos has Merge all (one control, never a single Merge), its stopped chain is a card with the honest gap
// and Retry, and each repo's deploy card names the repo it answers. A single-repo job's merge view, wait items and labels are as before.

import { describe, expect, it } from 'vitest';
import { type Job, type PrMerge, createJob, waitsOnYou } from '../../src/core/job.js';
import { transition } from '../../src/core/machine.js';
import { CHAIN_HELP, withExtraPr } from '../../src/core/multirepo.js';
import { mergeViewOf, waitItems, waitLabel } from '../../src/app/board.js';
import { waitCardOf } from '../../src/core/time.js';

const T0 = '2026-12-24T09:00:00.000Z';
const READY: PrMerge = { state: 'mergeable', files: [], at: T0, pr: 'open', checks: { total: 1, passed: 1, pending: [], failed: [] } };
const A = 'https://github.com/example/alpha/pull/11';
const B = 'https://github.com/example/beta/pull/12';

function multi(): Job {
  const job: Job = {
    ...createJob({ id: 'job-1', request: 'Change the contract', kind: 'build', repoPath: 'C:/alpha', baseBranch: 'main' }, T0),
    stage: 'pr',
    prUrl: A,
    prOpenedAt: T0,
    prMerge: READY,
    extras: [{ name: 'beta', repoPath: 'C:/beta', baseBranch: 'main', prRemote: 'origin', after: 'alpha' }],
  };
  return withExtraPr(job, 'beta', { url: B, openedAt: T0, merge: READY });
}

describe('Merge all on the board', () => {
  it('a job across repos shows one Merge all control, enabled, with Merge when checks pass; a single-repo job shows the Merge it always did', () => {
    const view = mergeViewOf(multi());
    expect(view).toMatchObject({ kind: 'merge', multi: true, block: null, offerWhenPass: true, armed: false, merging: false });
    const solo = mergeViewOf({ ...createJob({ id: 'job-2', request: 'x', kind: 'build', repoPath: 'C:/solo', baseBranch: 'main' }, T0), stage: 'pr', prUrl: A, prOpenedAt: T0, prMerge: READY });
    expect(solo).toMatchObject({ kind: 'merge', block: null, armed: false, merging: false });
    expect(solo !== null && 'multi' in solo).toBe(false);
  });

  it('a stopped chain is a card naming the repo, with the honest gap and Retry; a deploy that asks names its repo', () => {
    let job = multi();
    job = transition(job, { type: 'MergeAll', primary: 'alpha', order: ['alpha', 'beta'] }, T0).job;
    job = transition(job, { type: 'RepoMergeEnded', repo: null, ok: true, sha: 'a'.repeat(40) }, T0).job;
    job = transition(job, { type: 'DeployPlanned', mode: 'card', repo: 'alpha', sha: 'a'.repeat(40), restart: false, lines: ['ship'] }, T0).job;
    const asking = waitItems(job);
    expect(asking.map((i) => i.kind)).toEqual(['deploy']);
    expect(asking[0]).not.toHaveProperty('repo');
    expect(waitCardOf(job)).toMatchObject({ kind: 'deploy' });

    job = transition(job, { type: 'DeployAnswered', choice: 'yes' }, T0).job;
    job = transition(job, { type: 'DeployEnded', ok: true, steps: [], sha: 'a'.repeat(40), log: null, error: null }, T0).job;
    job = transition(job, { type: 'RepoMergeEnded', repo: 'beta', ok: false, error: 'base branch policy prohibits the merge' }, T0).job;
    expect(waitsOnYou(job)).toBe(true);
    const items = waitItems(job);
    expect(items).toHaveLength(1);
    const card = items[0];
    expect(card).toMatchObject({ kind: 'chain-stopped', repo: 'beta', help: CHAIN_HELP });
    expect(card && 'line' in card ? card.line : '').toBe('Merged 1 of 2. Stopped at beta: base branch policy prohibits the merge. alpha merged and deployed; beta still open.');
    expect(card && waitLabel(card)).toBe('Waiting on you: merge chain stopped at beta');
    expect(CHAIN_HELP).toContain('not atomic');
    expect(waitCardOf(job)).toMatchObject({ kind: 'chain-stopped', ref: 'beta' });
  });
});
