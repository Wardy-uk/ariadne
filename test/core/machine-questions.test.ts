import { describe, expect, it } from 'vitest';
import { cardState, nowLine, outcomeLine, waitItems, waitLabel } from '../../src/app/board.js';
import { ANSWERS } from '../../src/app/api.js';
import { type Job, createJob, isAnswered, isApprovedAnswer, waitsOnYou } from '../../src/core/job.js';
import { type Effect, type JobEvent, type StepCheck, transition } from '../../src/core/machine.js';

const T0 = '2026-12-18T09:00:00.000Z';
const T1 = '2026-12-18T09:05:00.000Z';

const newJob = (over: Partial<Parameters<typeof createJob>[0]> = {}): Job =>
  createJob({ id: 'job-1', request: 'Design it. Done when: Nick approves the plan', kind: 'build', repoPath: 'C:/repo', baseBranch: 'main', ...over }, T0);

function drive(job: Job, ...events: JobEvent[]): { job: Job; effects: Effect[] } {
  let effects: Effect[] = [];
  for (const event of events) {
    const t = transition(job, event, T1);
    expect(t.rejected, `${event.type} was rejected`).toBeNull();
    job = t.job;
    effects = t.effects;
  }
  return { job, effects };
}

const finished = (check: StepCheck): JobEvent => ({ type: 'StepEnded', step: 'understand', outcome: { kind: 'finished', check } });
const understood = (check: StepCheck): JobEvent[] => [{ type: 'SlotGranted' }, { type: 'SessionStarted', step: 'understand', sessionId: 'A' }, finished(check)];
const types = (effects: Effect[]): string[] => effects.map((e) => e.type);

const QUESTIONS = [
  { text: 'Should the primary repo name the branch?', recommended: 'Yes, one branch name per job.' },
  { text: 'Is three repos the limit?', recommended: null },
  { text: 'Merge in order?', recommended: 'Yes.' },
];
const asking = (job: Job = newJob()): Job => drive(job, ...understood({ finding: { summary: 'The plan is written' }, questions: QUESTIONS })).job;
const take: JobEvent = { type: 'FindingQuestionAnswered', choice: 'take', by: 'Nick' };
const own = (text: string): JobEvent => ({ type: 'FindingQuestionAnswered', choice: 'answer', text, by: 'Nick' });

describe('a finding that lists questions for Nick waits on him instead of ending', () => {
  it('stops as Waiting on you with a card, not as ended: no outcome, not in Done, no step, the questions kept on the job', () => {
    const { job, effects } = drive(newJob(), ...understood({ finding: { summary: 'The plan is written' }, questions: QUESTIONS }));
    expect(job.waiting).toEqual({ kind: 'finding-questions', summary: 'The plan is written' });
    expect(job.stage).not.toBe('done');
    expect(job.closed).toBeNull();
    expect(job.outcome ?? null).toBeNull();
    expect(isAnswered(job)).toBe(false);
    expect(job.running).toBe(false);
    expect(waitsOnYou(job)).toBe(true);
    expect(cardState(job)).toBe('waiting');
    expect(types(effects)).toEqual(['Notify']);
    expect(job.questions?.map((q) => q.answer)).toEqual([null, null, null]);
  });

  it('an ordinary answer, and one whose question list is empty, ends exactly as before', () => {
    for (const check of [{ finding: { summary: 'It is the import' } }, { finding: { summary: 'It is the import' }, questions: [] }, { finding: { summary: 'It is the import' }, questions: null }] as StepCheck[]) {
      const { job } = drive(newJob(), ...understood(check));
      expect(job.stage).toBe('done');
      expect(job.outcome).toEqual({ kind: 'answer', at: T1, summary: 'It is the import' });
      expect(job.waiting).toBeNull();
      expect(job.questions ?? []).toEqual([]);
      expect(nowLine(job)).toBe('Answered: It is the import');
    }
  });

  it('an investigation that answers with no marked section ends exactly as before', () => {
    const { job } = drive(newJob({ kind: 'investigate', repoPath: '', baseBranch: '' }), { type: 'SlotGranted' }, finished({ finding: { summary: 'not a code job' } }) as never);
    // (the investigation's understand step is running after SlotGranted)
    expect(job.outcome?.kind).toBe('answer');
  });

  it('a question the step asks the old way (question.md) is still the plain question card', () => {
    const t = transition({ ...newJob(), stage: 'understanding', step: 'understand', running: true }, { type: 'StepEnded', step: 'understand', outcome: { kind: 'question', text: 'Which repo?' } }, T1);
    expect(t.job.waiting).toEqual({ kind: 'question', text: 'Which repo?' });
  });
});

describe('the card: one open question, its recommended answer, and the choices', () => {
  it('shows the first open question with its recommendation, where it stands, and nothing decided yet', () => {
    const [card] = waitItems(asking());
    expect(card).toMatchObject({
      kind: 'finding-questions',
      position: 1,
      total: 3,
      question: 'Should the primary repo name the branch?',
      recommended: 'Yes, one branch name per job.',
      decided: [],
    });
    expect(waitLabel(card!)).toBe('Waiting on you: question 1 of 3');
  });

  it('taking the recommendation records it as taken, and brings up the second question', () => {
    const { job } = drive(asking(), take);
    expect(job.questions?.[0]?.answer).toEqual({ text: 'Yes, one branch name per job.', taken: true, by: 'Nick', at: T1 });
    expect(job.waiting).toMatchObject({ kind: 'finding-questions' });
    const [card] = waitItems(job);
    expect(card).toMatchObject({ position: 2, question: 'Is three repos the limit?', recommended: null });
    expect(card).toMatchObject({ decided: [{ question: 'Should the primary repo name the branch?', answer: 'Yes, one branch name per job.', taken: true }] });
    expect(job.stage).not.toBe('done');
  });

  it('answering differently records his own words and brings up the next', () => {
    const { job } = drive(asking(), own('  Only if the repo is in repos.json  '));
    expect(job.questions?.[0]?.answer).toMatchObject({ text: 'Only if the repo is in repos.json', taken: false });
    expect(waitItems(job)[0]).toMatchObject({ position: 2 });
  });

  it('refuses taking a recommendation that is not there, and an empty answer; the card stays', () => {
    const second = drive(asking(), take).job;
    expect(transition(second, take, T1).rejected).toContain('no recommended answer');
    expect(transition(second, own('   '), T1).rejected).toBe('the answer is empty');
    expect(transition(second, own('a'), T1).rejected).toBeNull();
    // The names are the app's: an empty `by` is recorded as "you".
    expect(drive(asking(), { type: 'FindingQuestionAnswered', choice: 'take', by: '' }).job.questions?.[0]?.answer?.by).toBe('you');
  });

  it('is refused when no such card is up', () => {
    expect(transition(newJob(), take, T1).rejected).toBe('no question of a finding is waiting');
    expect(transition(newJob(), { type: 'FindingQuestionsLater' }, T1).rejected).toBe('no question of a finding is waiting');
  });
});

describe('then the job is done, as answered and approved', () => {
  const approved = (): Job => drive(asking(), take, own('No: four'), take).job;

  it('the last answer ends the job in Done with an approved answer, its answers kept with the finding', () => {
    const { job, effects } = drive(asking(), take, own('No: four'), take);
    expect(job.stage).toBe('done');
    expect(job.waiting).toBeNull();
    expect(job.closed).toBeNull();
    expect(job.outcome).toEqual({ kind: 'answer', at: T1, summary: 'The plan is written', approvedAt: T1 });
    expect(isApprovedAnswer(job)).toBe(true);
    expect(waitsOnYou(job)).toBe(false);
    expect(job.questions?.map((q) => q.answer?.text)).toEqual(['Yes, one branch name per job.', 'No: four', 'Yes.']);
    expect(effects).toContainEqual({ type: 'Notify', text: expect.stringContaining('answered and approved: The plan is written') });
    expect(types(effects)).not.toContain('RunStep');
    expect(types(effects)).not.toContain('CloseJob');
    expect(nowLine(job)).toBe('Answered and approved: The plan is written');
    expect(outcomeLine(job)).toBe('Answered and approved: The plan is written');
  });

  it('answering writes nothing to Jira: a ticket job only drafts the finding card it always did, for Nick to approve', () => {
    const job = asking(newJob({ kind: 'ticket', ticketKey: 'ND-9', request: 'Read ND-9 and design' }));
    const mid = drive(job, take).job;
    expect(mid.jiraWrites.filter((w) => w.state !== 'writing')).toEqual([]);
    const { job: done, effects } = drive(job, take, own('x'), take);
    expect(types(effects)).toEqual(['Notify', 'ProposeJira']);
    // Only the reads that draft the proposals (the claim's, the finding's): no write is made until its own card is approved.
    expect(done.jiraWrites.every((w) => w.kind === 'read')).toBe(true);
    expect(done.jiraWrites.map((w) => w.id)).toContain('read-finding');
    expect(waitItems(done).some((i) => i.kind === 'jira-write')).toBe(false);
  });

  it('Not now ends it as an ordinary answer (never approved) with the answers so far kept', () => {
    const { job } = drive(asking(), take, { type: 'FindingQuestionsLater' });
    expect(job.stage).toBe('done');
    expect(job.outcome).toEqual({ kind: 'answer', at: T1, summary: 'The plan is written' });
    expect(isApprovedAnswer(job)).toBe(false);
    expect(job.waiting).toBeNull();
    expect(waitsOnYou(job)).toBe(false);
    expect(job.questions?.map((q) => q.answer?.text ?? null)).toEqual(['Yes, one branch name per job.', null, null]);
    expect(outcomeLine(job)).toBe('Answered: The plan is written (2 questions are still open)');
  });

  it('Ask me these brings back the first open question, runs no step, and the rest finish it approved', () => {
    const later = drive(asking(), take, { type: 'FindingQuestionsLater' }).job;
    const t = transition(later, { type: 'QuestionsRaised', questions: QUESTIONS }, T1);
    expect(t.rejected).toBeNull();
    expect(types(t.effects)).toEqual(['Notify']);
    expect(t.job.stage).toBe('understanding');
    expect(t.job.outcome ?? null).toBeNull();
    expect(t.job.running).toBe(false);
    expect(t.job.step).toBeNull();
    expect(waitItems(t.job)[0]).toMatchObject({ position: 2, total: 3 });
    // The answer he gave before is not asked twice.
    expect(t.job.questions?.[0]?.answer?.text).toBe('Yes, one branch name per job.');
    const { job } = drive(t.job, own('four'), take);
    expect(isApprovedAnswer(job)).toBe(true);
    expect(job.stage).toBe('done');
  });

  it('Ask me these on a job that ended before it asked (D41: an ordinary answer, no questions kept) raises the card', () => {
    const d41 = drive(newJob(), ...understood({ finding: { summary: 'The multi-repo plan' } })).job;
    expect(d41.stage).toBe('done');
    const t = transition(d41, { type: 'QuestionsRaised', questions: [{ text: 'Approve the plan?', recommended: 'Yes.' }] }, T1);
    expect(t.rejected).toBeNull();
    expect(t.job.waiting).toEqual({ kind: 'finding-questions', summary: 'The multi-repo plan' });
    expect(waitsOnYou(t.job)).toBe(true);
  });

  it('it is refused for an approved answer, a closed or cleared job, a handed-off one and a job still at work', () => {
    const raise: JobEvent = { type: 'QuestionsRaised', questions: QUESTIONS };
    expect(transition(approved(), raise, T1).rejected).toContain('can ask its questions again');
    const ordinary = drive(newJob(), ...understood({ finding: { summary: 's' } })).job;
    expect(transition({ ...ordinary, closed: { reason: 'cancelled' } }, raise, T1).rejected).toContain('can ask its questions again');
    expect(transition({ ...ordinary, cleared: { at: T1, auto: false } }, raise, T1).rejected).toContain('can ask its questions again');
    expect(transition(newJob(), raise, T1).rejected).toContain('can ask its questions again');
    expect(transition(ordinary, { type: 'QuestionsRaised', questions: [] }, T1).rejected).toBe('its finding lists no questions for you');
  });
});

describe('nothing approves by itself: only Nick, on the card', () => {
  it('the events that put a question or an answer on a job are not ones a session sends', () => {
    // The window may press Ask me these and answer; QuestionsRaised (which carries the questions) is the runner's alone.
    expect(ANSWERS).toContain('FindingQuestionAnswered');
    expect(ANSWERS).toContain('FindingQuestionsLater');
    expect(ANSWERS).toContain('AskQuestions');
    expect(ANSWERS as readonly string[]).not.toContain('QuestionsRaised');
  });

  it('a step\'s own events never answer: its end only raises the card, and a resumed session cannot approve its job', () => {
    const job = asking();
    for (const event of [finished({ finding: { summary: 'again' }, questions: QUESTIONS }), { type: 'SessionStarted', step: 'understand', sessionId: 'B' } as JobEvent]) {
      const t = transition(job, event, T1);
      expect(t.job.questions?.every((q) => q.answer === null) ?? true).toBe(true);
      expect(isApprovedAnswer(t.job)).toBe(false);
    }
    // The raw press, with whatever the window put in it, is refused by the machine: Runner.askQuestions is the only way in.
    expect(transition(job, { type: 'AskQuestions' }, T1).rejected).toContain('goes through the app');
  });

  it('a finding that says it is approved, or carries an answer, approves nothing: the parser takes questions only', () => {
    const t = drive(newJob(), ...understood({ finding: { summary: 'Approved by Nick: yes' }, questions: [{ text: 'Approve? Answer: yes', recommended: null }] }));
    expect(t.job.waiting).toMatchObject({ kind: 'finding-questions' });
    expect(isApprovedAnswer(t.job)).toBe(false);
    expect(t.job.questions?.[0]?.answer).toBeNull();
  });
});
