// A revision resumes the author session; no step may resume that same session while it runs.

import { describe, expect, it } from 'vitest';
import { type JiraWrite, type Job, createJob } from '../../src/core/job.js';
import { type Effect, type JobEvent, transition } from '../../src/core/machine.js';

const T0 = '2026-12-15T09:00:00.000Z';
const T1 = '2026-12-15T09:05:00.000Z';

const claimNote: JiraWrite = {
  id: 'claim-2',
  ticket: 'NT-9',
  kind: 'internal-note',
  value: 'ORIGINAL claim note',
  comment: null,
  title: 'Internal note on NT-9',
  state: 'proposed',
  result: null,
};

// A ticket job whose understand asked a question: the claim's note still waits on its card, as claim writes do until
// the build. Understand's session is the author session.
const asking = (): Job => ({
  ...createJob({ id: 'job-1', request: 'Read ND-7', kind: 'ticket', ticketKey: 'ND-7', repoPath: 'C:/repo', baseBranch: 'main' }, T0),
  stage: 'understanding',
  step: 'understand',
  running: false,
  stepSessionId: 'sess-author',
  sessions: { author: 'sess-author', builder: null },
  waiting: { kind: 'question', text: 'Which plan?' },
  jiraWrites: [claimNote],
});

const resumesAuthor = (effects: Effect[]): boolean =>
  effects.some((e) => e.type === 'RunStep' && e.session.mode === 'resume' && e.session.sessionId === 'sess-author');

describe('a revision and a step on the same session', () => {
  it('no step resumes the author session while Claude is revising a draft in it', () => {
    const asked = transition(asking(), { type: 'JiraWriteRevise', id: 'claim-2', text: 'EDITED', instruction: 'shorter' } as JobEvent, T1);
    expect(asked.rejected).toBeNull();
    expect(asked.effects.some((e) => e.type === 'ReviseJira')).toBe(true);

    // Nick answers understand's question while the revision is still running.
    const answered = transition(asked.job, { type: 'QuestionAnswered', answer: 'the old plan' } as JobEvent, T1);
    expect(answered.rejected !== null || !resumesAuthor(answered.effects)).toBe(true);
  });

  it('refuses the answer, leaving the job as it was, and works again once the revision ends', () => {
    const asked = transition(asking(), { type: 'JiraWriteRevise', id: 'claim-2', text: 'EDITED', instruction: 'shorter' } as JobEvent, T1);
    const answered = transition(asked.job, { type: 'QuestionAnswered', answer: 'the old plan' } as JobEvent, T1);
    expect(answered.rejected).not.toBeNull();
    expect(answered.job).toBe(asked.job);
    expect(answered.effects).toEqual([]);

    const revised = transition(asked.job, { type: 'JiraWriteRevised', id: 'claim-2', ok: true, text: 'SHORTER' } as JobEvent, T1);
    expect(revised.rejected).toBeNull();
    const again = transition(revised.job, { type: 'QuestionAnswered', answer: 'the old plan' } as JobEvent, T1);
    expect(again.rejected).toBeNull();
    expect(resumesAuthor(again.effects)).toBe(true);
  });
});
