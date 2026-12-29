import { describe, expect, it } from 'vitest';
import { cardState, nowLine, outcomeLine, stepsOf, waitItems } from '../../src/app/board.js';
import { costJobOf } from '../../src/core/cost.js';
import { type Job, createJob, isAnswered, isHandedOff, isPlainKind, isTriaged, triageCarriesOn, waitsOnYou } from '../../src/core/job.js';
import { leanOf, leanWhyNot } from '../../src/core/lean.js';
import { type Effect, type JobEvent, type StepCheck, transition } from '../../src/core/machine.js';
import { type TriageVerdict, parseVerdict } from '../../src/core/triage.js';

const T0 = '2026-12-29T09:00:00.000Z';
const T1 = '2026-12-29T09:05:00.000Z';

const newJob = (): Job => createJob({ id: 'job-1', request: 'Triage ND-123', kind: 'triage', ticketKey: 'ND-123', repoPath: '', baseBranch: '' }, T0);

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
const finished = (check: StepCheck = {}): JobEvent => ({ type: 'StepEnded', step: 'understand', outcome: { kind: 'finished', check } }) as JobEvent;
const started: JobEvent = { type: 'SessionStarted', step: 'understand', sessionId: 'A' } as JobEvent;
const running = [{ type: 'SlotGranted' } as JobEvent, started];
const types = (effects: Effect[]): string[] => effects.map((e) => e.type);

const EVIDENCE = '\n## Evidence\n\n- ND-123: the customer lists the missing row\n';
const md = (verdict: string, extra = ''): string => `Verdict: ${verdict}\nConfidence: high\nCheap check: duplicate\nNext step: Close it as a duplicate of ND-100.\nSummary: Same as ND-100.\n${EVIDENCE}${extra}`;
const verdictOf = (text: string): NonNullable<StepCheck['verdict']> => parseVerdict(text);
const closeVerdict: StepCheck = { verdict: verdictOf(md('close')) };

describe('a triage job runs understand only (check 2)', () => {
  it('SlotGranted runs understand with no Jira read and no claim', () => {
    const t = transition(newJob(), { type: 'SlotGranted' }, T1);
    expect(t.rejected).toBeNull();
    expect(t.job.step).toBe('understand');
    expect(t.job.running).toBe(true);
    expect(t.job.jiraWrites).toEqual([]);
    expect(types(t.effects)).toEqual(['RunStep']);
  });

  it('an NT triage raises no claim at start either: no assign, transition, picked-up note or read', () => {
    const nt = createJob({ id: 'job-nt', request: 'Triage NT-45', kind: 'triage', ticketKey: 'NT-45', repoPath: '', baseBranch: '' }, T0);
    const t = transition(nt, { type: 'SlotGranted' }, T1);
    expect(t.rejected).toBeNull();
    expect(t.job.jiraWrites).toEqual([]);
    expect(types(t.effects)).toEqual(['RunStep']);
    // And after its verdict the only thing proposed is the verdict read.
    const done = drive(nt, ...running, finished({ verdict: verdictOf(md('close')) }));
    expect(done.job.jiraWrites.map((w) => w.id)).toEqual(['read-verdict']);
    expect(types(done.effects)).toEqual(['Notify', 'ProposeJira']);
  });

  it('is a plain job: no repo, no build or fix, never lean', () => {
    const job = newJob();
    expect(isPlainKind(job)).toBe(true);
    expect(leanWhyNot(job)).toBe('a triage is understand');
    expect(leanOf({ ...job, lean: true })).toBe(false);
    expect(stepsOf(job, []).map((s) => s.step)).toEqual(['understand']);
  });

  it('refuses Hard and build or fix events, as for an investigation', () => {
    const job = drive(newJob(), ...running).job;
    expect(transition({ ...job, running: false, step: null }, { type: 'SetHard', hard: true }, T1).rejected).toMatch(/triage job has no build or fix/);
    expect(transition(drive(newJob(), { type: 'SlotGranted' }).job, { type: 'SetHard', hard: true }, T1).rejected).toMatch(/running/);
    // Nothing a triage's understand reports can start plan or build.
    const { job: after } = drive(newJob(), ...running, finished({ ...closeVerdict, briefExists: true, doneWhenExists: true, visibleChange: true }));
    expect(after.stage).toBe('done');
    expect(after.step).toBeNull();
  });
});

describe('a valid verdict ends the job (checks 5 and 7)', () => {
  const code = drive(newJob(), ...running, finished({ verdict: verdictOf(md('code fix')) }));

  it('ends in Done with the whole verdict on its outcome, not closed, not merged, not answered or handed off', () => {
    const { job } = code;
    expect(job.stage).toBe('done');
    expect(job.closed).toBeNull();
    expect(job.running).toBe(false);
    expect(job.stopped).toBeNull();
    expect(job.outcome).toMatchObject({ kind: 'verdict', summary: 'Same as ND-100.' });
    const verdict = (job.outcome as { verdict: TriageVerdict }).verdict;
    expect(verdict).toMatchObject({ verdict: 'code-fix', confidence: 'high', cheapCheck: 'duplicate', nextStep: 'Close it as a duplicate of ND-100.', evidence: ['ND-123: the customer lists the missing row'] });
    expect(isTriaged(job)).toBe(true);
    expect(isAnswered(job)).toBe(false);
    expect(isHandedOff(job)).toBe(false);
  });

  it('keeps a support fix\'s steps, check and draft reply, and a need-information question and who it is for', () => {
    const support = drive(
      newJob(),
      ...running,
      finished({ verdict: verdictOf(md('support fix', '\n## Steps\n\n1. Re-run it.\n\n## Check it worked\n\nThe row is back.\n\n## Draft reply\n\nHello.\n')) }),
    ).job;
    expect((support.outcome as { verdict: TriageVerdict }).verdict).toMatchObject({ steps: ['Re-run it.'], check: 'The row is back.', draftReply: 'Hello.' });
    const need = drive(newJob(), ...running, finished({ verdict: verdictOf(md('need information', '\n## Question\n\nWhich branch?\n\nAsk: the customer\n')) })).job;
    expect((need.outcome as { verdict: TriageVerdict }).verdict).toMatchObject({ question: 'Which branch?', askWho: 'the customer' });
  });

  it('is costed as ended, never delivered', () => {
    const cost = costJobOf(code.job);
    expect(cost.delivered).toBe('not-delivered');
  });

  it('proposes only the verdict write: the notification, then a read for the verdict moment, never a claim', () => {
    const { job, effects } = code;
    expect(job.jiraWrites).toHaveLength(1);
    expect(job.jiraWrites[0]).toMatchObject({ id: 'read-verdict', kind: 'read', value: 'verdict', ticket: 'ND-123', state: 'writing' });
    expect(job.waiting).toBeNull();
    // This is a single-ticket code fix, so it also carries on into a build (see "a code fix carries on" below).
    expect(types(effects)).toEqual(['Notify', 'ProposeJira', 'StartFromTriage']);
    expect(effects[0]).toMatchObject({ text: expect.stringContaining('triaged: code fix (high)') });
    expect(effects[1]).toMatchObject({ type: 'ProposeJira', moment: 'verdict' });
  });

  it('the drafted card waits on the owner, is written only once approved, and skipping it writes nothing', () => {
    const { job } = code;
    const proposed = drive(job, {
      type: 'JiraWritesProposed',
      moment: 'verdict',
      writes: [{ id: 'verdict-1', ticket: 'ND-123', kind: 'comment', value: 'text', comment: null, title: 'Post as comment on ND-123' }],
    }).job;
    expect(proposed.jiraWrites.map((w) => [w.id, w.state])).toEqual([['verdict-1', 'proposed']]);
    expect(waitsOnYou(proposed)).toBe(true);
    const skipped = drive(proposed, { type: 'JiraWriteSkipped', id: 'verdict-1' } as JobEvent);
    expect(types(skipped.effects)).not.toContain('WriteJira');
    expect(skipped.job.jiraWrites.map((w) => w.state)).toEqual(['skipped']);
    expect(waitsOnYou(skipped.job)).toBe(false);
  });

  it('a triage with no ticket key (free text) drafts nothing and emits only the notification', () => {
    const free = createJob({ id: 'job-3', request: 'Triage this', kind: 'triage', ticketKey: null, repoPath: '', baseBranch: '' }, T0);
    const { job, effects } = drive(free, ...running, finished({ verdict: verdictOf(md('close')) }));
    expect(job.jiraWrites).toEqual([]);
    expect(waitsOnYou(job)).toBe(false);
    expect(waitItems(job)).toEqual([]);
    expect(types(effects)).toEqual(['Notify']);
  });

  it('shows on the card as the verdict line', () => {
    expect(nowLine(code.job)).toBe('Triage: code fix (high confidence): Close it as a duplicate of ND-100.');
    expect(outcomeLine(code.job)).toBe('Triage: code fix (high confidence): Close it as a duplicate of ND-100.');
    expect(cardState(code.job)).toBe('done');
  });
});

describe('what stops a triage (checks 4 and 6)', () => {
  it('an unusable verdict stops with its reason, and Resume reruns understand', () => {
    const bad = verdictOf(md('maybe'));
    const { job } = drive(newJob(), ...running, finished({ verdict: bad }));
    expect(job.stage).not.toBe('done');
    expect(job.stopped).toBeTruthy();
    expect(job.stopped?.reason).toBe('verdict.md: "maybe" is not a verdict (close, reply, support fix, code fix, escalate, need information)');
    expect(job.outcome ?? null).toBeNull();
    const resumed = transition(job, { type: 'Resume' }, T1);
    expect(resumed.rejected).toBeNull();
    expect(resumed.job.running).toBe(true);
    expect(resumed.job.step).toBe('understand');
  });

  it('a verdict beside finding.md, handoff.md or found.md stops "exactly one"', () => {
    for (const extra of [{ finding: { summary: 's' } }, { handoff: { summary: 's', limit: 'l' } }, { foundRepo: { repo: 'hub', why: 'w' } }] satisfies StepCheck[]) {
      const { job } = drive(newJob(), ...running, finished({ ...closeVerdict, ...extra }));
      expect(job.stopped?.reason).toMatch(/exactly one verdict\.md \(it also wrote (finding|handoff|found)\.md\)/);
      expect(job.stage).not.toBe('done');
    }
  });

  it('none of them stops "ended without verdict.md"', () => {
    const { job } = drive(newJob(), ...running, finished({ briefExists: true, doneWhenExists: true, visibleChange: false }));
    expect(job.stopped?.reason).toBe('the triage ended without verdict.md');
  });

  it('a finding with no verdict stops: a triage never ends as an answer', () => {
    const { job } = drive(newJob(), ...running, finished({ finding: { summary: 'an answer' } }));
    expect(job.stopped?.reason).toMatch(/instead of verdict\.md/);
    expect(job.outcome ?? null).toBeNull();
  });

  it('stop.md still closes it with its reason, and question.md still raises the question', () => {
    const closed = drive(newJob(), ...running, finished({ stopReason: 'the engineer said stop', ...closeVerdict })).job;
    expect(closed.closed?.reason).toBe('understand stopped it: the engineer said stop');
    const asked = drive(newJob(), ...running, { type: 'StepEnded', step: 'understand', outcome: { kind: 'question', text: 'Which ticket?' } } as JobEvent).job;
    expect(asked.waiting).toMatchObject({ kind: 'question', text: 'Which ticket?' });
    expect(waitsOnYou(asked)).toBe(true);
  });
});

describe('a code fix carries on into a build (single ticket only)', () => {
  const verdictCheck = (v: string): StepCheck => ({ verdict: verdictOf(md(v)) });
  const endedWith = (job: Job, v: string) => drive(job, ...running, finished(verdictCheck(v)));
  const bulk = (): Job => createJob({ id: 'job-b', request: 'Triage ND-123', kind: 'triage', ticketKey: 'ND-123', repoPath: '', baseBranch: '', bulk: true }, T0);

  it('a single-ticket code fix ends Done as before and adds one StartFromTriage effect; no other verdict does', () => {
    const code = endedWith(newJob(), 'code fix');
    expect(code.job.stage).toBe('done');
    expect(code.job.outcome).toMatchObject({ kind: 'verdict', verdict: { verdict: 'code-fix' } });
    expect(code.job.jiraWrites.map((w) => w.id)).toEqual(['read-verdict']);
    expect(types(code.effects)).toEqual(['Notify', 'ProposeJira', 'StartFromTriage']);
    for (const other of ['close', 'escalate']) expect(types(endedWith(newJob(), other).effects)).toEqual(['Notify', 'ProposeJira']);
    const reply = drive(newJob(), ...running, finished({ verdict: verdictOf(md('reply', '\n## Draft reply\n\nHi.\n')) }));
    expect(types(reply.effects)).toEqual(['Notify', 'ProposeJira']);
    const support = drive(newJob(), ...running, finished({ verdict: verdictOf(md('support fix', '\n## Steps\n\n1. Re-run it.\n\n## Check it worked\n\nBack.\n\n## Draft reply\n\nHi.\n')) }));
    expect(types(support.effects)).toEqual(['Notify', 'ProposeJira']);
    const need = drive(newJob(), ...running, finished({ verdict: verdictOf(md('need information', '\n## Question\n\nWhich?\n\nAsk: the customer\n')) }));
    expect(types(need.effects)).toEqual(['Notify', 'ProposeJira']);
  });

  it('a bulk triage ends Done with its verdict and nothing else: no Jira read or card, no carry-on effect, no wait, no handedOn', () => {
    const code = endedWith(bulk(), 'code fix');
    expect(types(code.effects)).toEqual(['Notify']);
    expect(code.job.jiraWrites).toEqual([]);
    expect(code.job.waiting).toBeNull();
    expect('handedOn' in code.job).toBe(false);
    // The same running triage, bulk or not: the bulk transition is the single one less its Jira read and its one carry-on effect.
    const ending = { type: 'StepEnded', step: 'understand', outcome: { kind: 'finished', check: verdictCheck('code fix') } } as JobEvent;
    const running1 = drive(newJob(), ...running).job;
    const single = transition(running1, ending, T1);
    const asBulk = transition({ ...running1, bulk: true }, ending, T1);
    expect(asBulk.rejected).toBeNull();
    expect(asBulk.job).toStrictEqual({ ...single.job, bulk: true, jiraWrites: [] });
    expect(asBulk.effects).toStrictEqual(single.effects.filter((e) => e.type !== 'StartFromTriage' && e.type !== 'ProposeJira'));
  });

  it('a triage with no ticket key carries nothing on', () => {
    const keyless = createJob({ id: 'job-k', request: 'Triage', kind: 'triage', ticketKey: null, repoPath: '', baseBranch: '' }, T0);
    expect(types(endedWith(keyless, 'code fix').effects)).not.toContain('StartFromTriage');
  });

  it('TriageRepoAsked puts one which-repo card on the Done triage; a second is refused', () => {
    const done = endedWith(newJob(), 'code fix').job;
    const asked = drive(done, { type: 'TriageRepoAsked', candidates: ['web', 'api'], why: 'ND-123 is about X, and more than one repo serves it' });
    expect(asked.job.waiting).toEqual({ kind: 'triage-repo', candidates: ['web', 'api'], why: 'ND-123 is about X, and more than one repo serves it' });
    expect(waitsOnYou(asked.job)).toBe(true);
    expect(waitItems(asked.job).filter((i) => i.kind === 'triage-repo')).toHaveLength(1);
    expect(transition(asked.job, { type: 'TriageRepoAsked', candidates: ['web'], why: 'again' }, T1).rejected).toMatch(/already up/);
    // Clear refuses while it asks.
    expect(transition(asked.job, { type: 'Clear' }, T1).rejected).toMatch(/choose the repo/);
  });

  it('TriageRepoAsked is refused for a bulk triage, another verdict, or one already handed on', () => {
    expect(transition(endedWith(bulk(), 'code fix').job, { type: 'TriageRepoAsked', candidates: ['web'], why: 'x' }, T1).rejected).toMatch(/no code fix/);
    expect(transition(endedWith(newJob(), 'close').job, { type: 'TriageRepoAsked', candidates: ['web'], why: 'x' }, T1).rejected).toMatch(/no code fix/);
    const handed = drive(endedWith(newJob(), 'code fix').job, { type: 'TriageHandedOn', jobId: 'nd-123-aaa', repoName: 'web' }).job;
    expect(transition(handed, { type: 'TriageRepoAsked', candidates: ['web'], why: 'x' }, T1).rejected).toMatch(/no code fix/);
  });

  it('TriageHandedOn records handedOn and clears the card; a second is refused', () => {
    const asked = drive(endedWith(newJob(), 'code fix').job, { type: 'TriageRepoAsked', candidates: ['web'], why: 'x' }).job;
    const handed = drive(asked, { type: 'TriageHandedOn', jobId: 'nd-123-aaa', repoName: 'web' });
    expect(handed.job.handedOn).toEqual({ jobId: 'nd-123-aaa', repoName: 'web' });
    expect(handed.job.waiting).toBeNull();
    expect(handed.job.stage).toBe('done');
    expect(types(handed.effects)).toEqual(['Notify']);
    expect(transition(handed.job, { type: 'TriageHandedOn', jobId: 'nd-123-bbb', repoName: 'web' }, T1).rejected).toMatch(/already been carried on/);
    expect(transition(newJob(), { type: 'TriageHandedOn', jobId: 'x', repoName: 'web' }, T1).rejected).toMatch(/no triage verdict/);
  });

  it('TriageRepoLater clears the card and starts nothing; it needs the card', () => {
    const asked = drive(endedWith(newJob(), 'code fix').job, { type: 'TriageRepoAsked', candidates: ['web'], why: 'x' }).job;
    const later = drive(asked, { type: 'TriageRepoLater' });
    expect(later.job.waiting).toBeNull();
    expect(later.effects).toEqual([]);
    expect(later.job.handedOn ?? null).toBeNull();
    expect(later.job.carryLater).toBe(true);
    expect(transition(later.job, { type: 'TriageRepoLater' }, T1).rejected).toMatch(/no which-repo/);
  });

  it('createJob leaves bulk and handedOn out unless set; an old job reads as single-ticket and not handed on', () => {
    const plain = newJob();
    expect('bulk' in plain).toBe(false);
    expect('handedOn' in plain).toBe(false);
    expect(bulk().bulk).toBe(true);
    const old = endedWith(newJob(), 'code fix').job;
    expect('bulk' in old).toBe(false);
    expect(triageCarriesOn(old)).toBe(true);
    expect(triageCarriesOn({ ...old, handedOn: { jobId: 'j', repoName: 'r' } })).toBe(false);
    expect(triageCarriesOn({ ...old, bulk: true })).toBe(false);
    expect(triageCarriesOn({ ...old, ticketKey: null })).toBe(false);
    expect(triageCarriesOn(newJob())).toBe(false);
  });
});

describe('every other job reads as before', () => {
  it('a ticket job\'s SlotGranted still proposes the claim; an investigation\'s does not', () => {
    const ticket = createJob({ id: 'job-2', request: 'Read ND-1', kind: 'ticket', ticketKey: 'ND-1', repoPath: 'C:/repo', baseBranch: 'main' }, T0);
    const t = transition(ticket, { type: 'SlotGranted' }, T1);
    expect(types(t.effects)).toEqual(['RunStep', 'ProposeJira']);
    expect(t.effects[1]).toMatchObject({ moment: 'claim' });
    const inv = createJob({ id: 'job-4', request: 'Find ND-1', kind: 'investigate', ticketKey: 'ND-1', repoPath: '', baseBranch: '' }, T0);
    expect(types(transition(inv, { type: 'SlotGranted' }, T1).effects)).toEqual(['RunStep']);
  });

  it('a ticket job with a verdict in its check is untouched by it (only a triage reads verdict)', () => {
    const ticket = createJob({ id: 'job-2', request: 'Read ND-1', kind: 'ticket', ticketKey: 'ND-1', repoPath: 'C:/repo', baseBranch: 'main' }, T0);
    const { job } = drive(ticket, { type: 'SlotGranted' }, { type: 'JiraWritesProposed', moment: 'claim', writes: [] }, started, finished({ ...closeVerdict, finding: { summary: 'an answer' } }));
    expect(job.outcome).toMatchObject({ kind: 'answer' });
  });
});
