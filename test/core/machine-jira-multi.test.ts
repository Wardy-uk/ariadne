// MR9 in the machine: Jira once for a job across repos. The claim is read once when the job starts, the PR moment once when the PRs are open,
// and the merged moment ONLY when the last repo is merged and deployed (never after the first or second merge, never while the chain is
// stopped). Every write is still a card Nick approves, one at a time. And, for every path this part touches, a single-repo job reads and
// behaves as before.

import { describe, expect, it } from 'vitest';
import { type Job, type PrMerge, createJob } from '../../src/core/job.js';
import { type Effect, type JobEvent, type StepCheck, transition } from '../../src/core/machine.js';
import { chainJiraNote, withExtraPr } from '../../src/core/multirepo.js';

const T0 = '2026-12-24T09:00:00.000Z';
const T1 = '2026-12-24T09:05:00.000Z';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const A = 'https://github.com/example/alpha/pull/11';
const B = 'https://github.com/example/beta/pull/12';
const C = 'https://github.com/example/gamma/pull/13';

const READY: PrMerge = { state: 'mergeable', files: [], at: T0, pr: 'open', checks: { total: 1, passed: 1, pending: [], failed: [] } };
const ORDER: JobEvent = { type: 'MergeAll', primary: 'alpha', order: ['alpha', 'beta', 'gamma'] };

const EXTRAS = [
  { name: 'beta', repoPath: 'C:/beta', baseBranch: 'dev', prRemote: 'origin', after: 'alpha' },
  { name: 'gamma', repoPath: 'C:/gamma', baseBranch: 'main', prRemote: 'origin', after: 'beta' },
];

/** A ticket job across three repos, queued and not started. */
const queued = (): Job => ({ ...createJob({ id: 'job-1', request: 'Read ND-7 and change the contract', kind: 'ticket', ticketKey: 'ND-7', repoPath: 'C:/alpha', baseBranch: 'main' }, T0), extras: EXTRAS });

/** The same job at its three open PRs, each read mergeable, the claim already made. */
function atPrs(): Job {
  let job: Job = { ...queued(), stage: 'pr', prUrl: A, prOpenedAt: T0, prMerge: READY };
  job = withExtraPr(job, 'beta', { url: B, openedAt: T0, merge: READY });
  return withExtraPr(job, 'gamma', { url: C, openedAt: T0, merge: READY });
}

function run(job: Job, ...events: JobEvent[]): { job: Job; effects: Effect[]; all: Effect[] } {
  let effects: Effect[] = [];
  const all: Effect[] = [];
  for (const event of events) {
    const t = transition(job, event, T1);
    expect(t.rejected, `${event.type} was rejected`).toBeNull();
    job = t.job;
    effects = t.effects;
    all.push(...t.effects);
  }
  return { job, effects, all };
}
const rejected = (job: Job, event: JobEvent): string | null => transition(job, event, T1).rejected;
const proposals = (effects: Effect[]): string[] => effects.filter((e) => e.type === 'ProposeJira').map((e) => (e as { moment: string }).moment);
const writeEffects = (effects: Effect[]): number => effects.filter((e) => e.type === 'WriteJira').length;
const ids = (job: Job): string[] => job.jiraWrites.map((w) => w.id);
const planned = (extra: string | null, repo: string, sha: string): JobEvent => ({ type: 'DeployPlanned', mode: 'auto', repo, sha, restart: false, lines: ['ship'], ...(extra === null ? {} : { extra }) });
const deployed = (extra: string | null, sha: string): JobEvent => ({ type: 'DeployEnded', ok: true, steps: [{ line: 'ship', state: 'ok', output: null }], sha, log: null, error: null, ...(extra === null ? {} : { extra }) });
const mergedRepo = (repo: string | null, name: string, sha: string): JobEvent[] => [
  { type: 'RepoMergeEnded', repo, ok: true, sha },
  planned(repo, name, sha),
  deployed(repo, sha),
];

describe('Jira once: the claim', () => {
  it('a three-repo ticket job reads the ticket once when it starts, one claim set for the one ticket', () => {
    const start = run(queued(), { type: 'SlotGranted' });
    expect(proposals(start.effects)).toEqual(['claim']);
    expect(ids(start.job)).toEqual(['read-claim']);
    // The claim is a card like any other: nothing is written until Nick approves it.
    expect(start.job.jiraWrites[0]).toMatchObject({ ticket: 'ND-7', kind: 'read', state: 'writing' });
    expect(writeEffects(start.all)).toBe(0);
  });
});

describe('Jira once: the PR moment', () => {
  it('open-pr ending (every repo has its PR) proposes the pr moment ONCE for the whole job, not once per repo', () => {
    const gate: Job = { ...queued(), stage: 'pr', waiting: { kind: 'open-pr' } };
    const opened = run(
      gate,
      { type: 'OpenPrApproved' },
      { type: 'RepoPrOpened', repo: null, prUrl: A },
      { type: 'RepoPrOpened', repo: 'beta', prUrl: B },
      { type: 'RepoPrOpened', repo: 'gamma', prUrl: C },
    );
    // No repo's PR on its own proposes anything.
    expect(proposals(opened.all)).toEqual([]);
    expect(ids(opened.job)).toEqual([]);
    const check: StepCheck = { prUrl: A };
    const done = run(opened.job, { type: 'StepEnded', step: 'open-pr', outcome: { kind: 'finished', check } });
    expect(proposals(done.effects)).toEqual(['pr']);
    expect(ids(done.job)).toEqual(['read-pr']);
  });

  it('the drafted PR writes arrive as proposed cards: none is written until approved, one at a time, in order', () => {
    const withRead = transition({ ...atPrs(), jiraWrites: [{ id: 'read-pr', ticket: 'ND-7', kind: 'read', value: 'pr', comment: null, title: 'Read ND-7 to draft the pr writes', state: 'writing', result: null }] }, { type: 'JiraWritesProposed', moment: 'pr', writes: [
      { id: 'pr-1', ticket: 'ND-7', kind: 'transition', value: 'To Peer Review', comment: `PRs for review, in merge order:\n1. ${A}\n2. ${B}\n3. ${C}`, title: 'Move ND-7 to To Peer Review' },
    ] }, T1);
    expect(withRead.rejected).toBeNull();
    expect(withRead.job.jiraWrites.map((w) => [w.id, w.state])).toEqual([['pr-1', 'proposed']]);
    expect(writeEffects(withRead.effects)).toBe(0);
    // Approving makes exactly that write; approving anything else is refused.
    expect(rejected(withRead.job, { type: 'JiraWriteApproved', id: 'pr-9' })).not.toBeNull();
    const approved = run(withRead.job, { type: 'JiraWriteApproved', id: 'pr-1' });
    expect(writeEffects(approved.effects)).toBe(1);
    expect(approved.job.jiraWrites[0]?.state).toBe('writing');
  });
});

describe('Jira once: the merged moment waits for the last repo', () => {
  it('nothing of it exists after the first or second merge, and it is proposed once, after the third merge and deploy', () => {
    const job = run(atPrs(), ORDER).job;
    const seen: Effect[] = [];

    const a = run(job, ...mergedRepo(null, 'alpha', SHA_A));
    seen.push(...a.all);
    expect(ids(a.job)).toEqual([]);
    expect(proposals(a.all)).toEqual([]);
    expect(a.job.stage).toBe('pr');

    const b = run(a.job, ...mergedRepo('beta', 'beta', SHA_B));
    seen.push(...b.all);
    expect(ids(b.job)).toEqual([]);
    expect(proposals(b.all)).toEqual([]);
    expect(b.job.stage).toBe('pr');

    // gamma merged but its deploy not yet finished: still nothing.
    const cMerged = run(b.job, { type: 'RepoMergeEnded', repo: 'gamma', ok: true, sha: SHA_C }, planned('gamma', 'gamma', SHA_C));
    expect(ids(cMerged.job)).toEqual([]);
    expect(proposals(cMerged.all)).toEqual([]);

    const c = run(cMerged.job, deployed('gamma', SHA_C));
    expect(c.job.stage).toBe('done');
    expect(proposals(c.effects)).toEqual(['merged']);
    expect(ids(c.job)).toEqual(['read-merged']);
    expect(proposals(seen)).toEqual([]);
  });

  it('the merged writes are cards too: drafted as proposed, never written until Nick approves each', () => {
    const done = run(run(atPrs(), ORDER).job, ...mergedRepo(null, 'alpha', SHA_A), ...mergedRepo('beta', 'beta', SHA_B), ...mergedRepo('gamma', 'gamma', SHA_C)).job;
    const proposed = run(done, {
      type: 'JiraWritesProposed',
      moment: 'merged',
      writes: [
        { id: 'merged-1', ticket: 'NT-5', kind: 'internal-note', value: 'merged', comment: null, title: 'Internal note on NT-5' },
        { id: 'merged-2', ticket: 'ND-7', kind: 'transition', value: 'Done', comment: null, title: 'Move ND-7 to Done' },
      ],
    });
    expect(proposed.job.jiraWrites.map((w) => [w.id, w.state])).toEqual([['merged-1', 'proposed'], ['merged-2', 'proposed']]);
    expect(writeEffects(proposed.all)).toBe(0);
    // In order: the transition cannot be approved before the note.
    expect(rejected(proposed.job, { type: 'JiraWriteApproved', id: 'merged-2' })).toMatch(/approve .* first/);
    const first = run(proposed.job, { type: 'JiraWriteApproved', id: 'merged-1' });
    expect(writeEffects(first.effects)).toBe(1);
    // A failed write goes back to its card and is never made again by itself.
    const failed = run(first.job, { type: 'JiraWriteEnded', id: 'merged-1', ok: false, result: 'twg said no' });
    expect(writeEffects(failed.effects)).toBe(0);
    expect(failed.job.jiraWrites[0]?.state).toBe('failed');
  });
});

describe('Jira once: a chain that stops midway leaves the ticket where it was', () => {
  it('a refused merge of beta: no merged moment, no Jira write or read, and the card says the ticket is as it was', () => {
    const afterAlpha = run(atPrs(), ORDER, ...mergedRepo(null, 'alpha', SHA_A)).job;
    const before = JSON.stringify(afterAlpha.jiraWrites);
    const stopped = run(afterAlpha, { type: 'RepoMergeEnded', repo: 'beta', ok: false, error: 'base branch policy prohibits the merge' });
    expect(stopped.job.chain?.stopped).toMatchObject({ repo: 'beta' });
    expect(JSON.stringify(stopped.job.jiraWrites)).toBe(before);
    expect(proposals(stopped.all)).toEqual([]);
    expect(writeEffects(stopped.all)).toBe(0);
    expect(stopped.job.stage).toBe('pr');
    expect(chainJiraNote(stopped.job)).toBe('ND-7 stays as it is in Jira: nothing more is written to it until the last PR is merged and deployed.');
  });

  it('a failed deploy of alpha stops it before beta: still nothing written; Retry to the end then proposes the merged moment once', () => {
    const merged = run(atPrs(), ORDER, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A }, planned(null, 'alpha', SHA_A));
    const failed = run(merged.job, { type: 'DeployEnded', ok: false, steps: [{ line: 'ship', state: 'failed', output: null }], sha: SHA_A, log: null, error: 'boom' });
    expect(failed.job.chain?.stopped).toMatchObject({ repo: 'alpha' });
    expect(ids(failed.job)).toEqual([]);
    expect(proposals(failed.all)).toEqual([]);

    const rest = run(failed.job, { type: 'DeployAnswered', choice: 'yes' }, deployed(null, SHA_A), ...mergedRepo('beta', 'beta', SHA_B), ...mergedRepo('gamma', 'gamma', SHA_C));
    expect(rest.job.stage).toBe('done');
    expect(proposals(rest.all)).toEqual(['merged']);
    expect(ids(rest.job)).toEqual(['read-merged']);
  });

  it('a job with no ticket has no Jira note to say', () => {
    expect(chainJiraNote({ ...atPrs(), ticketKey: null })).toBeNull();
  });
});

describe('a single-repo job is unchanged on every path this part touches', () => {
  const solo = (): Job => createJob({ id: 'job-2', request: 'Read ND-8 and fix it', kind: 'ticket', ticketKey: 'ND-8', repoPath: 'C:/solo', baseBranch: 'main' }, T0);
  const SOLO_PR = 'https://github.com/example/solo/pull/3';

  it('claim: one read-claim and one ProposeJira, as before', () => {
    const t = run(solo(), { type: 'SlotGranted' });
    expect(proposals(t.effects)).toEqual(['claim']);
    expect(ids(t.job)).toEqual(['read-claim']);
    expect('extras' in t.job).toBe(false);
    expect('chain' in t.job).toBe(false);
  });

  it('PR moment: open-pr ending proposes pr once', () => {
    const job: Job = { ...solo(), stage: 'pr', waiting: { kind: 'open-pr' } };
    const t = run(job, { type: 'OpenPrApproved' }, { type: 'StepEnded', step: 'open-pr', outcome: { kind: 'finished', check: { prUrl: SOLO_PR } } });
    expect(proposals(t.effects)).toEqual(['pr']);
    expect(ids(t.job)).toEqual(['read-pr']);
    expect(t.job.prUrl).toBe(SOLO_PR);
  });

  it('merged moment: PrMerged goes to Done and proposes merged at once (no chain, no per-repo events)', () => {
    const job: Job = { ...solo(), stage: 'pr', prUrl: SOLO_PR, prOpenedAt: T0, prMerge: READY };
    const t = run(job, { type: 'PrMerged', sha: SHA_A });
    expect(t.job.stage).toBe('done');
    expect(proposals(t.effects)).toEqual(['merged']);
    expect(ids(t.job)).toEqual(['read-merged']);
    expect(t.effects).toContainEqual({ type: 'PlanDeploy', sha: SHA_A });
    expect('chain' in t.job).toBe(false);
    expect('extras' in t.job).toBe(false);
  });

  it('the per-repo events are refused for it, and a stopped-chain note is for jobs across repos only', () => {
    const job: Job = { ...solo(), stage: 'pr', prUrl: SOLO_PR, prOpenedAt: T0, prMerge: READY };
    expect(rejected(job, ORDER)).toBe('only a job across repos merges all its PRs');
    expect(rejected(job, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A })).toBe('no such repo to merge');
  });
});
