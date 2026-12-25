// MR9 on the board: the stopped-chain card says, truly, that the Jira ticket is as it was and nothing more is written to it. A job with no ticket
// has no such line, and a single-repo job has no chain card at all.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { type Job, type PrMerge, createJob } from '../../src/core/job.js';
import { transition } from '../../src/core/machine.js';
import { withExtraPr } from '../../src/core/multirepo.js';
import { waitItems } from '../../src/app/board.js';
import { WaitPanel } from '../../src/app/renderer/WaitPanel.js';

const T0 = '2026-12-24T09:00:00.000Z';
const SHA = 'a'.repeat(40);
const READY: PrMerge = { state: 'mergeable', files: [], at: T0, pr: 'open', checks: { total: 1, passed: 1, pending: [], failed: [] } };
const NOTE = 'ND-7 stays as it is in Jira: nothing more is written to it until the last PR is merged and deployed.';

function stopped(ticketKey: string | null): Job {
  let job: Job = {
    ...createJob({ id: 'job-1', request: 'Change the contract', kind: ticketKey === null ? 'build' : 'ticket', ...(ticketKey === null ? {} : { ticketKey }), repoPath: 'C:/alpha', baseBranch: 'main' }, T0),
    stage: 'pr',
    prUrl: 'https://github.com/example/alpha/pull/11',
    prOpenedAt: T0,
    prMerge: READY,
    extras: [{ name: 'beta', repoPath: 'C:/beta', baseBranch: 'main', prRemote: 'origin', after: 'alpha' }],
  };
  job = withExtraPr(job, 'beta', { url: 'https://github.com/example/beta/pull/12', openedAt: T0, merge: READY });
  job = transition(job, { type: 'MergeAll', primary: 'alpha', order: ['alpha', 'beta'] }, T0).job;
  job = transition(job, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA }, T0).job;
  job = transition(job, { type: 'DeployPlanned', mode: 'none', repo: 'alpha', sha: SHA, restart: false, lines: [] }, T0).job;
  return transition(job, { type: 'RepoMergeEnded', repo: 'beta', ok: false, error: 'base branch policy prohibits the merge' }, T0).job;
}

describe('the stopped chain card and Jira', () => {
  it('a ticket job: the card carries the line, the panel shows it, and nothing was written', () => {
    const job = stopped('ND-7');
    const item = waitItems(job).find((i) => i.kind === 'chain-stopped');
    expect(item).toMatchObject({ kind: 'chain-stopped', repo: 'beta', jira: NOTE });
    if (!item) throw new Error('no chain card');
    const html = renderToStaticMarkup(createElement(WaitPanel, { job, item, repos: [] }));
    expect(html).toContain(NOTE);
    expect(html).toContain('Merged 1 of 2. Stopped at beta');
    expect(job.jiraWrites).toEqual([]);
  });

  it('a job with no ticket has no Jira line', () => {
    const job = stopped(null);
    const item = waitItems(job).find((i) => i.kind === 'chain-stopped');
    expect(item).toMatchObject({ kind: 'chain-stopped', jira: null });
    if (!item) throw new Error('no chain card');
    expect(renderToStaticMarkup(createElement(WaitPanel, { job, item, repos: [] }))).not.toContain('stays as it is in Jira');
  });

  it('a single-repo job has no chain card and no Jira line on any wait item', () => {
    const solo: Job = { ...createJob({ id: 'job-2', request: 'Read ND-8', kind: 'ticket', ticketKey: 'ND-8', repoPath: 'C:/solo', baseBranch: 'main' }, T0), stage: 'pr', prUrl: 'https://github.com/example/solo/pull/3', prOpenedAt: T0, prMerge: READY };
    expect(waitItems(solo).some((i) => i.kind === 'chain-stopped')).toBe(false);
    expect(JSON.stringify(waitItems(solo))).not.toContain('stays as it is in Jira');
  });
});
