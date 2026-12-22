// A small world for the phone and reporter tests: a store of real jobs, moved only by the real machine, and the
// window's shared actions (actions.ts) over it. The runner's answer calls are stood in for by the same steps
// Runner.dispatch and Runner.answerApproval take (transition, save, tell onChange; mark the card answered), with each
// RunStep recorded as a step run, as the runner records them. Merge is a spy: the runner's mergeNow reads GitHub.

import { expect, vi } from 'vitest';
import { windowActions } from '../../src/app/actions.js';
import type { PhoneDeps } from '../../src/app/phone.js';
import { currentWaits } from '../../src/app/report.js';
import { type Job, createJob } from '../../src/core/job.js';
import { type JobEvent, transition } from '../../src/core/machine.js';
import type { ProjectView } from '../../src/core/project.js';
import { Store } from '../../src/store/store.js';

export const NOW = '2026-12-13T10:00:00.000Z';

export function phoneWorld(opts: { file?: string | undefined; onChange?: () => void } = {}) {
  const store = new Store(opts.file ?? ':memory:');
  const changed = (): void => opts.onChange?.();
  const dispatch = (jobId: string, event: JobEvent): string | null => {
    const before = store.getJob(jobId);
    if (!before) return `no job ${jobId}`;
    const t = transition(before, event, NOW);
    if (t.rejected !== null) return t.rejected;
    store.saveJob(t.job);
    for (const e of t.effects) if (e.type === 'RunStep') store.startRun(jobId, e.step, 's', NOW);
    changed();
    return null;
  };
  const runner = {
    dispatch,
    answerApproval: (id: string, allow: boolean): string | null => {
      const job = store.allJobs().find((j) => j.approvals.some((a) => a.id === id));
      if (!job) return `no approval ${id} is pending`;
      const refused = dispatch(job.id, { type: 'ApprovalAnswered', id, allow });
      if (refused === null) store.approvalAnswered(id, NOW, allow ? 'allowed' : 'denied');
      return refused;
    },
    markMerged: vi.fn(async (): Promise<string | null> => null),
    mergeNow: vi.fn(async (_jobId: string): Promise<string | null> => 'CI failed: build'),
    mergeWhenReady: vi.fn(async (): Promise<string | null> => null),
  };
  const projects = {
    setKeepGoing: vi.fn((name: string, on: boolean): string | null => {
      if (name !== 'Phone') return `no project called ${name}`;
      store.setKeepGoing(name, on, NOW);
      changed();
      return null;
    }),
    // Stands in for Projects.start: item P1 of Phone starts, anything else is refused with a reason, as the real one does.
    start: vi.fn(async (name: string, plannedId: string, _anyway: boolean): Promise<string | null> => {
      if (name !== 'Phone') return `no project called ${name}`;
      return plannedId === 'P1' ? null : `Phone has no planned job ${plannedId}`;
    }),
    // add-job is tested against the real Projects (phone-add-job.test.ts): here it adds nothing.
    add: vi.fn((_name: string, _phase: string, _drafts: unknown[], _onAdded?: (ids: string[]) => void): string | null => 'add is not stood in for here'),
    views: vi.fn(() => ({ projects: [] as ProjectView[], errors: [] as { file: string; reason: string }[] })),
  };
  const actions = windowActions({ runner, projects });
  const spy = {
    approve: vi.spyOn(actions, 'approve'),
    answer: vi.spyOn(actions, 'answer'),
    keepGoing: vi.spyOn(actions, 'keepGoing'),
    projectStart: vi.spyOn(actions, 'projectStart'),
  };
  const notes: { jobId: string; text: string }[] = [];
  const deps: PhoneDeps = {
    waits: () => currentWaits(store.allJobs(), (id) => store.runsFor(id).length),
    jobs: () => store.allJobs(),
    actions,
    note: (jobId, text) => notes.push({ jobId, text }),
  };
  const add = (id: string, ...events: JobEvent[]): Job => {
    store.saveJob(createJob({ id, request: `Request of ${id}`, kind: 'build', repoPath: 'C:/r/demo', baseBranch: 'main' }, NOW));
    changed();
    for (const e of events) expect(dispatch(id, e), `${e.type} on ${id}`).toBeNull();
    return store.getJob(id) as Job;
  };
  const job = (id: string): Job => store.getJob(id) as Job;
  const waitOf = (jobId: string): string => {
    const w = deps.waits().find((x) => x.jobId === jobId);
    if (!w) throw new Error(`no wait on ${jobId}`);
    return w.id;
  };
  return { store, runner, projects, actions, spy, notes, deps, add, job, waitOf, dispatch };
}

export const finished = (step: string, check: object = {}): JobEvent => ({ type: 'StepEnded', step, outcome: { kind: 'finished', check } }) as JobEvent;
export const started = (step: string, sessionId = 's'): JobEvent => ({ type: 'SessionStarted', step, sessionId }) as JobEvent;
export const understood = (visible: boolean): JobEvent[] => [
  { type: 'SlotGranted' },
  started('understand'),
  finished('understand', { briefExists: true, doneWhenExists: true, visibleChange: visible }),
];
export const atPlan: JobEvent[] = [...understood(true), started('plan'), finished('plan', { planExists: true })];
export const building: JobEvent[] = [...understood(false), started('build')];
export const asks: JobEvent = { type: 'StepEnded', step: 'build', outcome: { kind: 'question', text: 'Which file?' } };
export const approvalOn = (id: string, summary = 'npm install left-pad'): JobEvent => ({ type: 'ApprovalRequested', approval: { id, tool: 'Bash', summary } });
