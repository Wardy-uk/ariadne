import { describe, expect, it } from 'vitest';
import { type Job, createJob } from '../../src/core/job.js';
import { answeredLine, asked, askMeThese, carryAnswers, decidedOf, firstOpen, parseQuestions } from '../../src/core/questions.js';

const T0 = '2026-12-18T09:00:00.000Z';

describe('how the app knows a finding asks Nick: the marked `## Questions for Nick` section, and nothing else', () => {
  const finding = (section: string): string => `Summary: The plan is written\n\n## Found\nThe design.\n\n${section}\n\n## Still unknown\nNothing.\n`;

  it('reads each numbered item as a question, with its Recommended answer on or under it', () => {
    const md = finding(
      '## Questions for Nick\n\n1. Should the primary repo name the branch?\n   Recommended: Yes, one branch name per job.\n2. Is three repos the limit? **Recommended:** Yes.\n3. Anything else?\n',
    );
    expect(parseQuestions(md)).toEqual([
      { text: 'Should the primary repo name the branch?', recommended: 'Yes, one branch name per job.' },
      { text: 'Is three repos the limit?', recommended: 'Yes.' },
      { text: 'Anything else?', recommended: null },
    ]);
  });

  it('a recommendation may run over several lines', () => {
    const md = finding('## Questions for Nick\n\n1. Which order?\n   Recommended: Backend first,\n   then the app that uses it.\n');
    expect(parseQuestions(md)[0]).toEqual({ text: 'Which order?', recommended: 'Backend first, then the app that uses it.' });
  });

  it('stops at the next heading of any level: text under a sub-heading is not part of a question', () => {
    const md = '## Questions for Nick\n\n1. One?\n   Recommended: a\n\n### Notes\n\nplain text\n\n## Still unknown\n\n1. Not a question for Nick\n';
    expect(parseQuestions(md)).toEqual([{ text: 'One?', recommended: 'a' }]);
  });

  it('is not raised by accident: a finding without the heading, or with it and no item, asks nothing', () => {
    expect(parseQuestions('Summary: x\n\n## Found\n1. A numbered list that is not questions\n')).toEqual([]);
    expect(parseQuestions(finding('## Questions for Nick\n\nNone.\n'))).toEqual([]);
    // Questions as prose in the suggested reply, or at the foot of the finding, are not the section.
    expect(parseQuestions('Summary: x\n\n## Suggested reply\nQuestions for Nick: 1. Should it? Recommended: yes\n')).toEqual([]);
    // A heading only inside a code block is code.
    expect(parseQuestions('Summary: x\n\n```\n## Questions for Nick\n1. Quoted?\n```\n')).toEqual([]);
    // Too many to ask one at a time is not a list of questions.
    const many = Array.from({ length: 31 }, (_, i) => `${i + 1}. Q${i}?`).join('\n');
    expect(parseQuestions(finding(`## Questions for Nick\n\n${many}`))).toEqual([]);
  });

  it('an older finding\'s "Open questions" heading counts only when asked for leniently (Ask me these)', () => {
    const md = finding('## Open questions\n\n1. Is three repos the limit?\n   Recommended: Yes.\n');
    expect(parseQuestions(md)).toEqual([]);
    expect(parseQuestions(md, true)).toEqual([{ text: 'Is three repos the limit?', recommended: 'Yes.' }]);
    expect(parseQuestions(finding('## Questions for you\n\n- First?\n- Second?\n'), true).map((q) => q.text)).toEqual(['First?', 'Second?']);
  });

  it('never reads an answer from the file: an "Answer:" line is just text of the question', () => {
    const md = finding('## Questions for Nick\n\n1. Approve the plan?\n   Recommended: Yes.\n   Answer: yes, approved.\n');
    const [q] = asked(parseQuestions(md));
    expect(q?.answer).toBeNull();
    expect(firstOpen([q!])).toBe(0);
  });
});

describe('the questions on a job', () => {
  const list = carryAnswers(
    [
      { text: 'A?', recommended: 'yes' },
      { text: 'B?', recommended: null },
    ],
    [],
  );

  it('the first open one is asked; the line and the decided list follow the answers', () => {
    expect(firstOpen(list)).toBe(0);
    expect(answeredLine(list)).toBe('0 of 2 answered');
    const answered = [{ ...list[0]!, answer: { text: 'yes', taken: true, by: 'Nick', at: T0 } }, list[1]!];
    expect(firstOpen(answered)).toBe(1);
    expect(answeredLine(answered)).toBe('1 of 2 answered');
    expect(decidedOf(answered)).toEqual([{ question: 'A?', answer: 'yes', taken: true }]);
  });

  it('asking again keeps an answer already given, matched by the question\'s text', () => {
    const before = [{ ...list[0]!, answer: { text: 'no', taken: false, by: 'Nick', at: T0 } }, list[1]!];
    const again = carryAnswers([{ text: 'A?', recommended: 'yes' }, { text: 'C?', recommended: null }], before);
    expect(again.map((q) => q.answer?.text ?? null)).toEqual(['no', null]);
  });
});

describe('Ask me these is offered only for an answer that was never approved', () => {
  const answeredJob = (over: Partial<Job> = {}): Job => ({
    ...createJob({ id: 'job-1', request: 'Design it', kind: 'build', repoPath: 'C:/r', baseBranch: 'main' }, T0),
    stage: 'done',
    outcome: { kind: 'answer', at: T0, summary: 'The plan is written' },
    ...over,
  });
  const OPEN = 'Summary: x\n\n## Open questions\n\n1. Is it?\n';

  it('offered from the stored finding (D41: its questions were text at the foot), or from open questions kept on the job', () => {
    expect(askMeThese(answeredJob(), OPEN)).toBe(true);
    expect(askMeThese(answeredJob(), 'Summary: x\n\n## Found\nnothing to ask\n')).toBe(false);
    expect(askMeThese(answeredJob(), null)).toBe(false);
    expect(askMeThese(answeredJob({ questions: asked([{ text: 'Q?', recommended: null }]) }), null)).toBe(true);
  });

  it('not for an approved answer, a handed-off or ended job, a cleared one, or a job that is not done', () => {
    expect(askMeThese(answeredJob({ outcome: { kind: 'answer', at: T0, summary: 's', approvedAt: T0 } }), OPEN)).toBe(false);
    expect(askMeThese(answeredJob({ outcome: { kind: 'handoff', at: T0, summary: 's', limit: 'l', branch: null } }), OPEN)).toBe(false);
    expect(askMeThese(answeredJob({ closed: { reason: 'cancelled' } }), OPEN)).toBe(false);
    expect(askMeThese(answeredJob({ cleared: { at: T0, auto: false } }), OPEN)).toBe(false);
    expect(askMeThese(answeredJob({ outcome: null }), OPEN)).toBe(false);
  });
});
