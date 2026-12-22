import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { windowActions } from '../../src/app/actions.js';
import { ANSWERS } from '../../src/app/api.js';
import { ApiProvider } from '../../src/app/renderer/apiContext.js';
import { WaitPanel } from '../../src/app/renderer/WaitPanel.js';
import { waitItems } from '../../src/app/board.js';
import { type Job, createJob } from '../../src/core/job.js';
import { type JobEvent, transition } from '../../src/core/machine.js';
import { type ProjectView, type PlannedView, doneCount, hideDone, phaseLine, progressLine, viewOf, type ResolvedProject } from '../../src/core/project.js';

const T0 = '2026-12-18T09:00:00.000Z';

const asking = (): Job => {
  let job: Job = createJob({ id: 'job-1', request: 'Design it. Done when: Nick approves the plan', kind: 'build', repoPath: 'C:/repo', baseBranch: 'main', project: { project: 'Ariadne', plannedId: 'D41' } }, T0);
  for (const event of [
    { type: 'SlotGranted' },
    { type: 'SessionStarted', step: 'understand', sessionId: 'A' },
    {
      type: 'StepEnded',
      step: 'understand',
      outcome: { kind: 'finished', check: { finding: { summary: 'The plan' }, questions: [{ text: 'Approve the plan?', recommended: 'Yes.' }, { text: 'Three repos?', recommended: null }] } },
    },
  ] as JobEvent[]) job = transition(job, event, T0).job;
  return job;
};

describe('the card Nick answers on', () => {
  const html = (job: Job): string => {
    const [item] = waitItems(job);
    return renderToStaticMarkup(createElement(ApiProvider, { api: {} as never }, createElement(WaitPanel, { job, item: item!, repos: [] })));
  };

  it('shows one open question with its recommended answer, and take, answer differently and not now', () => {
    const out = html(asking());
    expect(out).toContain('Question 1 of 2');
    expect(out).toContain('Approve the plan?');
    expect(out).toContain('Recommended answer');
    expect(out).toContain('Yes.');
    expect(out).not.toContain('Three repos?');
    for (const label of ['Take the recommendation', 'Answer differently', 'Not now']) expect(out).toContain(label);
  });

  it('after the first answer shows the second question, with no recommendation to take, and what was decided', () => {
    const job = transition(asking(), { type: 'FindingQuestionAnswered', choice: 'take', by: 'Nick' }, T0).job;
    const out = html(job);
    expect(out).toContain('Question 2 of 2');
    expect(out).toContain('Three repos?');
    expect(out).not.toContain('Recommended answer');
    expect(out).toContain('Decided so far (1)');
    expect(out).toMatch(/<button[^>]*disabled=""[^>]*>Take the recommendation/);
  });
});

describe('answering goes through the window\'s actions: the app says who, and Ask me these sends only a press', () => {
  const sent: { id: string; event: JobEvent }[] = [];
  const asked: string[] = [];
  const actions = (who?: () => string) =>
    windowActions({
      runner: {
        dispatch: (id: string, event: JobEvent) => (sent.push({ id, event }), null),
        answerApproval: () => null,
        markMerged: () => null,
        mergeNow: () => null,
        mergeWhenReady: () => null,
        askQuestions: (id: string) => (asked.push(id), null),
      } as never,
      projects: { setKeepGoing: () => null, start: async () => null, add: () => null, views: () => ({ projects: [], errors: [] }) },
      ...(who ? { who } : {}),
    });

  it('records the confirmed account, whatever the window says, and keeps only the choice and his words', () => {
    sent.length = 0;
    actions(() => 'Nick Ward').answer('job-1', { type: 'FindingQuestionAnswered', choice: 'answer', text: 'No: four', by: 'Someone Else' });
    actions().answer('job-1', { type: 'FindingQuestionAnswered', choice: 'take', by: 'Not Me', questions: [{ text: 'x' }] } as never);
    expect(sent.map((s) => s.event)).toEqual([
      { type: 'FindingQuestionAnswered', choice: 'answer', text: 'No: four', by: 'Nick Ward' },
      { type: 'FindingQuestionAnswered', choice: 'take', text: '', by: 'you' },
    ]);
  });

  it('Ask me these reaches the runner as a press alone; the window cannot supply the questions', () => {
    sent.length = 0;
    asked.length = 0;
    actions().answer('job-9', { type: 'AskQuestions', questions: [{ text: 'Approve?', recommended: 'Yes' }] } as never);
    expect(asked).toEqual(['job-9']);
    expect(sent).toEqual([]);
    // QuestionsRaised, the event that carries questions, is not an answer the window may send.
    expect(ANSWERS as readonly string[]).not.toContain('QuestionsRaised');
    expect(actions().answer('job-9', { type: 'QuestionsRaised', questions: [{ text: 'Approve?', recommended: 'Yes' }] })).toBe('not an answer the window may send');
    expect(sent).toEqual([]);
  });
});

describe('a project counts an approved answer as done', () => {
  const project: ResolvedProject = {
    name: 'Ariadne',
    goal: 'g',
    file: 'a.json',
    phases: [
      {
        name: 'One',
        jobs: [
          { id: 'D41', request: 'Design it', repo: 'r', dependsOn: [], doneWhen: 'Nick approves', repoPath: 'C:/r', problem: null, moscow: 'must' },
          { id: 'D42', request: 'Do it', repo: 'r', dependsOn: ['D41'], doneWhen: 'done', repoPath: 'C:/r', problem: null, moscow: 'must' },
          { id: 'D43', request: 'Other', repo: 'r', dependsOn: [], doneWhen: 'done', repoPath: 'C:/r', problem: null, moscow: 'must' },
        ],
      },
    ],
  };
  const answer = (over: Partial<Job>): Job => ({
    ...createJob({ id: 'job-1', request: 'Design it', kind: 'build', repoPath: 'C:/r', baseBranch: 'main', project: { project: 'Ariadne', plannedId: 'D41' } }, T0),
    stage: 'done',
    ...over,
  });
  const viewWith = (jobs: Job[]): ProjectView => viewOf(project, jobs, new Set(), false);
  const row = (v: ProjectView, id: string): PlannedView => v.phases[0]!.jobs.find((j) => j.id === id)!;

  const approvedJob = answer({
    outcome: { kind: 'answer', at: T0, summary: 'The plan', approvedAt: T0 },
    questions: [{ text: 'Approve the plan?', recommended: 'Yes.', answer: { text: 'Yes.', taken: true, by: 'Nick', at: T0 } }],
  });

  it('is done like a merge: doneCount includes it, Hide done hides it, the next job is offered, and the progress line says merged or approved', () => {
    const v = viewWith([approvedJob]);
    expect(row(v, 'D41').state).toBe('merged');
    expect(row(v, 'D41').approved).toBe(true);
    expect(row(v, 'D41').endedReason).toBeNull();
    expect(row(v, 'D42').state).toBe('offered');
    expect(doneCount(v)).toBe(1);
    expect(hideDone(v).phases[0]!.jobs.map((j) => j.id)).toEqual(['D42', 'D43']);
    expect(progressLine(v.phases[0]!.progress)).toBe('1 planned · 0 running · 1 merged or approved'.replace('1 planned', '2 planned'));
    expect(phaseLine(v)).toBe('Phase 1 · 1 of 3 merged or approved');
  });

  it('the row shows what was decided', () => {
    expect(row(viewWith([approvedJob]), 'D41').decided).toEqual([{ question: 'Approve the plan?', answer: 'Yes.', taken: true }]);
  });

  it('a project with no approved answer keeps the line it always had', () => {
    const merged = answer({ closed: null, prUrl: 'https://x/pr/1' });
    const v = viewWith([merged]);
    expect(progressLine(v.phases[0]!.progress)).toBe('2 planned · 0 running · 1 merged');
    expect(phaseLine(v)).toBe('Phase 1 · 1 of 3 merged');
    expect(row(v, 'D41').approved).toBeUndefined();
  });

  it('an ordinary answer, one left with Not now, or a cancelled one stays ended with Start again, and is not hidden', () => {
    const ordinary = answer({ outcome: { kind: 'answer', at: T0, summary: 'a finding' } });
    const later = answer({
      outcome: { kind: 'answer', at: T0, summary: 'The plan' },
      questions: [{ text: 'Approve the plan?', recommended: null, answer: null }],
    });
    for (const job of [ordinary, later, answer({ closed: { reason: 'cancelled' } })]) {
      const v = viewWith([job]);
      expect(row(v, 'D41').state).toBe('ended');
      expect(row(v, 'D42').state).toBe('waiting');
      expect(doneCount(v)).toBe(0);
      expect(hideDone(v).phases[0]!.jobs.map((j) => j.id)).toContain('D41');
      expect(progressLine(v.phases[0]!.progress)).toBe('3 planned · 0 running · 0 merged');
    }
    expect(row(viewWith([later]), 'D41').endedReason).toContain('1 question is still open');
  });

  it('while its questions wait on Nick the planned job is running, not done', () => {
    const v = viewWith([asking()]);
    expect(row(v, 'D41').state).toBe('running');
    expect(doneCount(v)).toBe(0);
  });
});
