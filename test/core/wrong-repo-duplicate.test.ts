import { describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { type JobEvent, type StepCheck, transition } from '../../src/core/machine.js';
import { parseStopRepos } from '../../src/runner/handover.js';

const T0 = '2026-12-14T09:00:00.000Z';
const T1 = '2026-12-14T09:05:00.000Z';

function drive(job: Job, ...events: JobEvent[]): Job {
  for (const event of events) {
    const t = transition(job, event, T1);
    expect(t.rejected, `${event.type} was rejected`).toBeNull();
    job = t.job;
  }
  return job;
}

const finished = (check: StepCheck): JobEvent => ({ type: 'StepEnded', step: 'understand', outcome: { kind: 'finished', check } }) as JobEvent;
const started: JobEvent = { type: 'SessionStarted', step: 'understand', sessionId: 'A' } as JobEvent;
const claimed: JobEvent = { type: 'JiraWritesProposed', moment: 'claim', writes: [] };

describe('a wrong-repo stop that names the same repo twice', () => {
  it('is one entry per repo, whys joined', () => {
    const repos = parseStopRepos('Repo: hub\nWhy: the member page\nRepo: HUB\nWhy: the member API\n');
    expect(repos).toEqual([{ repo: 'hub', why: 'the member page; the member API' }]);
  });

  it('does not close the first job as carried on twice by one Start there', () => {
    const stopRepos = parseStopRepos('Repo: hub\nWhy: the member page\nRepo: hub\nWhy: the member API\n');
    const job = createJob({ id: 'job-1', request: 'Read ND-123 and fix it', kind: 'ticket', ticketKey: 'ND-123', repoPath: 'C:/repo', baseBranch: 'main' }, T0);
    const card = drive(job, { type: 'SlotGranted' }, claimed, started, finished({ stopReason: 'belongs in hub', stopRepos }));
    expect(card.waiting?.kind).toBe('repo-found');
    const after = transition(card, { type: 'InvestigationHandedOn', jobId: 'nd-123-a', repoName: 'hub', repo: 'hub' }, T1).job;
    expect(after.closed?.reason ?? '').not.toBe('wrong repo: carried on as nd-123-a (hub), nd-123-a (hub)');
    expect(after.closed?.reason).toContain('nd-123-a');
  });
});
