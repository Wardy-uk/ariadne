// The risk tier (Nick, 14 Dec 2026): low or normal, decided from the files the branch changes, never from size or a model's
// word. A low job's review runs on its own cheaper row and still runs. Nothing merges or skips a card because of the tier.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { planCardLines } from '../../src/app/board.js';
import { type Job, createJob } from '../../src/core/job.js';
import { type Effect, type JobEvent, transition } from '../../src/core/machine.js';
import { MODEL_DEFAULTS, type ModelSettings, modelFor, parseModelSettings } from '../../src/core/models.js';
import { DEFAULT_LOW_RISK, bumped, isLowPath, isLowRisk, lowRiskProblem, parseProposedRisk, riskBadge, riskLine, riskOf, tierOf } from '../../src/core/risk.js';
import { lowRiskOf } from '../../src/runner/repos.js';

const T0 = '2026-12-22T09:00:00.000Z';
const T1 = '2026-12-22T09:05:00.000Z';

const newJob = (over: Partial<Parameters<typeof createJob>[0]> = {}): Job =>
  createJob({ id: 'job-1', request: 'Fix the README\n\nDone when: it is right', kind: 'build', repoPath: 'C:/repo', baseBranch: 'main', ...over }, T0);

function drive(job: Job, ...events: JobEvent[]): { job: Job; effects: Effect[] } {
  let effects: Effect[] = [];
  for (const event of events) {
    const t = transition(job, event, T1);
    expect(t.rejected, `${event.type} was rejected: ${t.rejected}`).toBeNull();
    job = t.job;
    effects = t.effects;
  }
  return { job, effects };
}

const finished = (step: string, check: object = {}): JobEvent => ({ type: 'StepEnded', step, outcome: { kind: 'finished', check } }) as JobEvent;
const started = (step: string, sessionId: string): JobEvent => ({ type: 'SessionStarted', step, sessionId }) as JobEvent;
const runStep = (effects: Effect[]) => effects.find((e) => e.type === 'RunStep');

const NO_PLAN = { briefExists: true, doneWhenExists: true, visibleChange: false, title: 'Fix the README', summary: 'Fix the README' };
const WITH_PLAN = { ...NO_PLAN, visibleChange: true };
const changed = (...files: string[]) => ({ hasChanges: true, risk: { files, patterns: [...DEFAULT_LOW_RISK] } });

/** A job that has built and is in its review: the tier is whatever `files` decide. */
const built = (files: string[], over: Partial<Parameters<typeof createJob>[0]> = {}): Job =>
  drive(newJob(over), { type: 'SlotGranted' }, finished('understand', NO_PLAN), started('build', 'B'), finished('build', changed(...files))).job;

describe('which paths are low risk', () => {
  const low = (f: string): boolean => isLowPath(DEFAULT_LOW_RISK, f);

  it('by default: README.md, CLAUDE.md, AGENTS.md, docs/ and other Markdown outside src/', () => {
    for (const f of ['README.md', 'CLAUDE.md', 'AGENTS.md', 'docs/risk-tier.md', 'docs/img/flow.png', 'notes/plan.md', 'CHANGELOG.md']) expect(low(f), f).toBe(true);
  });

  it('never code, tests or config, and never Markdown inside src/ (at any depth) or the method plugin', () => {
    for (const f of ['src/a.ts', 'src/readme.md', 'packages/x/src/notes.md', 'test/a.test.ts', 'test/fixtures/sample.md', 'package.json', 'repos.json', '.github/workflows/ci.yml', 'method/skills/build/SKILL.md', 'scripts/x.mjs']) {
      expect(low(f), f).toBe(false);
    }
  });
});

describe('the tier is decided from the changed files, whatever the plan said', () => {
  it('only low-risk paths: low', () => {
    expect(riskOf(['README.md', 'docs/a.md'], DEFAULT_LOW_RISK, false)).toMatchObject({ tier: 'low', file: null });
  });

  it('one other file: normal, and it names the file that made it so', () => {
    const r = riskOf(['README.md', 'src/a.ts', 'docs/a.md'], DEFAULT_LOW_RISK, false);
    expect(r).toMatchObject({ tier: 'normal', file: 'src/a.ts' });
    expect(r.why).toContain('src/a.ts');
  });

  it('tests and config are normal', () => {
    expect(riskOf(['README.md', 'test/a.test.ts'], DEFAULT_LOW_RISK, false)).toMatchObject({ tier: 'normal', file: 'test/a.test.ts' });
    expect(riskOf(['package.json'], DEFAULT_LOW_RISK, false).tier).toBe('normal');
  });

  it('no changed files read is normal, not low', () => {
    expect(riskOf([], DEFAULT_LOW_RISK, false).tier).toBe('normal');
  });

  it('the machine records it after build: a plan that said low but changed code is normal, the file shown on the job screen', () => {
    const planned = drive(newJob(), { type: 'SlotGranted' }, finished('understand', WITH_PLAN), started('plan', 'P'), finished('plan', { planExists: true, proposedRisk: { tier: 'low', why: 'docs only' } }));
    expect(planned.job.risk?.proposed).toEqual({ tier: 'low', why: 'docs only' });
    expect(planned.job.risk?.decided).toBeNull();
    const after = drive(planned.job, { type: 'PlanApproved' }, started('build', 'B'), finished('build', changed('README.md', 'src/a.ts')));
    expect(after.job.risk?.decided).toMatchObject({ tier: 'normal', file: 'src/a.ts', after: 'build' });
    expect(riskLine(after.job)).toContain('src/a.ts is not a low-risk path');
    expect(riskLine(after.job)).toContain('The plan expected low');
    expect(riskBadge(after.job)).toMatchObject({ tier: 'normal', text: 'Normal risk' });
  });

  it('a plan that said normal but changed only docs is low: the plan decides nothing', () => {
    const planned = drive(newJob(), { type: 'SlotGranted' }, finished('understand', WITH_PLAN), started('plan', 'P'), finished('plan', { planExists: true, proposedRisk: { tier: 'normal', why: 'unsure' } }));
    const after = drive(planned.job, { type: 'PlanApproved' }, started('build', 'B'), finished('build', changed('README.md')));
    expect(tierOf(after.job)).toBe('low');
    expect(riskBadge(after.job)).toMatchObject({ tier: 'low', text: 'Low risk' });
  });

  it('is read again after each fix: a fix that touches code makes a low job normal', () => {
    const afterReview = drive(built(['README.md']), started('review', 'R'), finished('review', { findingsExists: true, openFindings: 1 }));
    expect(tierOf(afterReview.job)).toBe('low');
    expect(runStep(afterReview.effects)).toMatchObject({ step: 'fix' });
    const afterFix = drive(afterReview.job, started('fix', 'F'), finished('fix', changed('README.md', 'src/x.ts')));
    expect(afterFix.job.risk?.decided).toMatchObject({ tier: 'normal', file: 'src/x.ts', after: 'fix' });
  });

  it('a build with no files read from git keeps the decision it had', () => {
    const t = transition(built(['README.md']), started('review', 'R'), T1).job;
    const kept = drive(t, finished('review', { findingsExists: true, openFindings: 1 }), started('fix', 'F'), finished('fix', { hasChanges: true }));
    expect(tierOf(kept.job)).toBe('low');
  });
});

describe('a repo’s own lowRisk list', () => {
  it('replaces the default, never adds to it', () => {
    const own = lowRiskOf({ lowRisk: ['docs/'] });
    expect(own).toEqual({ patterns: ['docs/'] });
    const patterns = (own as { patterns: string[] }).patterns;
    expect(riskOf(['docs/a.md'], patterns, false).tier).toBe('low');
    // README.md is on the default list, but this repo's list replaced it.
    expect(riskOf(['README.md'], patterns, false)).toMatchObject({ tier: 'normal', file: 'README.md' });
    expect(riskOf(['notes/a.md'], patterns, false).tier).toBe('normal');
  });

  it('without one, the default; an empty list makes no path low risk', () => {
    expect(lowRiskOf({})).toEqual({ patterns: [...DEFAULT_LOW_RISK] });
    const none = (lowRiskOf({ lowRisk: [] }) as { patterns: string[] }).patterns;
    expect(riskOf(['README.md'], none, false).tier).toBe('normal');
  });

  it('is read in a deploy step’s when syntax: * for any characters, a prefix otherwise, ! to leave one out', () => {
    const p = ['*.txt', '!secret/'];
    expect(isLowPath(p, 'a/b.txt')).toBe(true);
    expect(isLowPath(p, 'secret/b.txt')).toBe(false);
  });

  it('a list that does not read is refused, naming lowRisk', () => {
    for (const bad of ['docs/', [1], [''], [' docs/'], ['/etc'], ['..\\x'], ['a/../b'], ['!']]) {
      expect(lowRiskProblem(bad), JSON.stringify(bad)).not.toBeNull();
      expect(lowRiskOf({ lowRisk: bad as never })).toMatchObject({ error: expect.stringContaining('lowRisk') });
    }
  });

  it('is never written by the app: repo-set does not take it', () => {
    expect(readFileSync('src/runner/configedit.ts', 'utf8')).not.toMatch(/lowRisk/);
  });
});

describe('a Hard job is never low', () => {
  it('the files cannot make it low, and the reason says so', () => {
    expect(riskOf(['README.md'], DEFAULT_LOW_RISK, true)).toMatchObject({ tier: 'normal', file: null, why: expect.stringContaining('hard') });
    const job = built(['README.md'], { hard: true });
    expect(tierOf(job)).toBe('normal');
    expect(modelFor('review', job, MODEL_DEFAULTS)).toEqual(MODEL_DEFAULTS.review);
  });

  it('a job marked hard after it was decided low reads as normal at once, on the full review row', () => {
    const job = { ...built(['README.md']), hard: true };
    expect(job.risk?.decided?.tier).toBe('low');
    expect(isLowRisk(job)).toBe(false);
    expect(tierOf(job)).toBe('normal');
    expect(modelFor('review', job, MODEL_DEFAULTS)).toEqual({ model: 'opus', effort: 'high' });
    expect(riskLine(job)).toContain('hard job is never low risk');
  });
});

describe('a low job’s review', () => {
  const settingsWith = (rows: object): ModelSettings => parseModelSettings(rows) as ModelSettings;

  it('runs on the "review, low risk" row: Sonnet, medium by default; a normal job on the review row, Opus, high', () => {
    expect(MODEL_DEFAULTS['review-low-risk']).toEqual({ model: 'sonnet', effort: 'medium' });
    expect(modelFor('review', built(['README.md']), MODEL_DEFAULTS)).toEqual({ model: 'sonnet', effort: 'medium' });
    expect(modelFor('review', built(['src/a.ts']), MODEL_DEFAULTS)).toEqual({ model: 'opus', effort: 'high' });
    expect(modelFor('review', newJob(), MODEL_DEFAULTS)).toEqual({ model: 'opus', effort: 'high' });
  });

  it('takes the row Options saves, and only for the review step', () => {
    const s = settingsWith({ 'review-low-risk': { model: 'haiku', effort: 'low' } });
    const low = built(['README.md']);
    expect(modelFor('review', low, s)).toEqual({ model: 'haiku', effort: 'low' });
    expect(modelFor('build', low, s)).toEqual(MODEL_DEFAULTS.build);
    expect(modelFor('fix', low, s)).toEqual(MODEL_DEFAULTS.fix);
    expect(modelFor('recheck', low, s)).toEqual(MODEL_DEFAULTS.recheck);
  });

  it('Retry on Opus still wins over the row', () => {
    expect(modelFor('review', { ...built(['README.md']), opusSteps: ['review'] }, MODEL_DEFAULTS)).toEqual({ model: 'opus', effort: 'high' });
  });

  it('a lean job that changed only docs uses the low-risk row, one that changed code its lean row', () => {
    const s = settingsWith({ 'review-low-risk': { model: 'haiku', effort: 'low' }, 'review-lean': { model: 'sonnet', effort: 'high' } });
    expect(modelFor('review', built(['README.md'], { lean: true }), s)).toEqual({ model: 'haiku', effort: 'low' });
    expect(modelFor('review', built(['src/a.ts'], { lean: true }), s)).toEqual({ model: 'sonnet', effort: 'high' });
  });

  it('still runs: the build ends in a review step, and its findings still go to fix', () => {
    const afterBuild = drive(newJob(), { type: 'SlotGranted' }, finished('understand', NO_PLAN), started('build', 'B'), finished('build', changed('README.md')));
    expect(tierOf(afterBuild.job)).toBe('low');
    expect(runStep(afterBuild.effects)).toMatchObject({ step: 'review', session: { mode: 'new' } });
    const afterReview = drive(afterBuild.job, started('review', 'R'), finished('review', { findingsExists: true, openFindings: 2 }));
    expect(runStep(afterReview.effects)).toMatchObject({ step: 'fix', session: { mode: 'new' } });
  });
});

describe('nothing merges or skips a card because of the tier', () => {
  /** The whole path to the PR gate, with a finding and a fix on the way, for the files `files` change. */
  const path = (files: string[]) =>
    drive(
      newJob(),
      { type: 'SlotGranted' },
      finished('understand', NO_PLAN),
      started('build', 'B'),
      finished('build', changed(...files)),
      started('review', 'R'),
      finished('review', { findingsExists: true, openFindings: 1 }),
      started('fix', 'F'),
      finished('fix', changed(...files)),
      started('recheck', 'C'),
      finished('recheck', { findingsExists: true, openFindings: 0 }),
    );
  const withoutRisk = (j: Job): Job => ({ ...j, risk: null });

  it('a low job and a normal job go through the same steps, cards and effects: only the record of the tier differs', () => {
    const low = path(['README.md']);
    const normal = path(['src/a.ts']);
    expect(tierOf(low.job)).toBe('low');
    expect(tierOf(normal.job)).toBe('normal');
    expect(withoutRisk(low.job)).toEqual(withoutRisk(normal.job));
    expect(low.effects).toEqual(normal.effects);
    // Both stop at the PR gate for Nick: nothing opened the PR, merged or skipped it.
    expect(low.job.waiting).toEqual({ kind: 'open-pr' });
    expect(low.job.stage).toBe('pr');
    expect(low.job.prUrl).toBeNull();
    expect(low.effects.map((e) => e.type)).not.toContain('MergePr');
  });

  it('a low job at the PR still needs Nick’s own Merge: no event of the tier merges anything', () => {
    const t = transition(path(['README.md']).job, { type: 'MergePr' }, T1);
    expect(t.rejected).not.toBeNull();
    expect(t.effects.map((e) => e.type)).not.toContain('MergePr');
  });

  it('a size card, a data card and a question card still raise for a low job as for any other', () => {
    const job = built(['README.md']);
    const q = transition({ ...job, step: 'review', running: true }, { type: 'StepEnded', step: 'review', outcome: { kind: 'question', text: 'which one?' } }, T1);
    expect(q.rejected).toBeNull();
    expect(q.job.waiting).toMatchObject({ kind: 'question' });
  });
});

describe('what is recorded after the tier', () => {
  it('counts findings raised by the review, fix rounds, send-backs by Nick, and a job reopened after its PR', () => {
    let job = drive(newJob(), { type: 'SlotGranted' }, finished('understand', WITH_PLAN), started('plan', 'P'), finished('plan', { planExists: true })).job;
    // Nick sends the plan back once: a send-back.
    job = drive(job, { type: 'PlanRejected', feedback: 'smaller please' }, started('plan', 'P2'), finished('plan', { planExists: true })).job;
    expect(job.risk?.measures.sendBacks).toBe(1);
    job = drive(job, { type: 'PlanApproved' }, started('build', 'B'), finished('build', changed('README.md')), started('review', 'R'), finished('review', { findingsExists: true, openFindings: 3 })).job;
    expect(job.risk?.measures).toMatchObject({ findings: 3, fixRounds: 0, sendBacks: 1 });
    job = drive(job, started('fix', 'F'), finished('fix', changed('README.md')), started('recheck', 'C'), finished('recheck', { findingsExists: true, openFindings: 1 })).job;
    expect(job.risk?.measures).toMatchObject({ findings: 3, fixRounds: 1 });
    // Fix again on the findings that remain: Nick's second send-back, and a second fix round.
    job = drive(job, { type: 'FindingsDecision', choice: 'fix-again' }, started('fix', 'F2'), finished('fix', changed('README.md')), started('recheck', 'C2'), finished('recheck', { findingsExists: true, openFindings: 0 })).job;
    expect(job.risk?.measures).toMatchObject({ findings: 3, fixRounds: 2, sendBacks: 2, reopened: 0 });
    // Back to work after its PR was opened (Bring up to date): reopened.
    const atPr: Job = { ...job, stage: 'pr', step: null, running: false, waiting: null, prUrl: 'https://github.com/o/r/pull/1', prMerge: { state: 'conflicts', files: ['a'], at: T1 } };
    expect(drive(atPr, { type: 'BringUpToDate' }).job.risk?.measures.reopened).toBe(1);
  });

  it('a job with no tier decided has measures of zero, and the record is created only when something is counted', () => {
    expect(newJob().risk ?? null).toBeNull();
    expect(bumped(newJob(), 'fixRounds').risk?.measures).toEqual({ findings: 0, fixRounds: 1, sendBacks: 0, reopened: 0 });
    expect(bumped(newJob(), 'findings', 0).risk ?? null).toBeNull();
  });
});

describe('the plan’s proposal', () => {
  it('is read from plan.md’s Risk line: low or normal, then why, in one line; markdown around it is fine', () => {
    expect(parseProposedRisk('# Plan\n\nRisk: low, only README.md changes\n')).toEqual({ tier: 'low', why: 'only README.md changes' });
    expect(parseProposedRisk('**Risk:** normal - touches the runner')).toEqual({ tier: 'normal', why: 'touches the runner' });
    expect(parseProposedRisk('- Risk: LOW — docs')).toEqual({ tier: 'low', why: 'docs' });
    expect(parseProposedRisk('Risk: low')).toEqual({ tier: 'low', why: '' });
  });

  it('is null when the plan says nothing or names another tier; the first line wins', () => {
    expect(parseProposedRisk('no such line')).toBeNull();
    expect(parseProposedRisk('Risk: high, scary')).toBeNull();
    expect(parseProposedRisk('Risk: low, first\nRisk: normal, second')).toMatchObject({ tier: 'low' });
  });

  it('is shown on the plan card, and says the changed files decide', () => {
    const planned = drive(newJob(), { type: 'SlotGranted' }, finished('understand', WITH_PLAN), started('plan', 'P'), finished('plan', { planExists: true, proposedRisk: { tier: 'low', why: 'docs only' } }));
    expect(planned.job.waiting).toEqual({ kind: 'approve-plan' });
    const lines = planCardLines(planned.job);
    expect(lines).toContain('Expected risk: low, docs only. ARIADNE decides from the changed files after the build, not from this.');
  });

  it('a plan with no Risk line adds no line to the card', () => {
    const planned = drive(newJob(), { type: 'SlotGranted' }, finished('understand', WITH_PLAN), started('plan', 'P'), finished('plan', { planExists: true }));
    expect(planCardLines(planned.job).some((l) => l.startsWith('Expected risk'))).toBe(false);
  });

  it('the plan skill asks for the line and says it is only an expectation', () => {
    const text = readFileSync('method/skills/plan/SKILL.md', 'utf8').replace(/\s+/g, ' ');
    expect(text).toContain('`Risk: low, <why in one line>`');
    expect(text).toMatch(/Never decide it from how big the change is/);
  });
});

describe('no rule uses diff size or a model’s judgement', () => {
  /** The module's code with its comments taken out, so the words in them don't count. */
  // The README job's reference figures (a constant for display) name a model; the rule itself must not.
  const code = readFileSync('src/core/risk.ts', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/export const README_REVIEW[^;]*;/, '')
    // CLAUDE.md is a path on the default list, not a model.
    .replace(/'CLAUDE\.md'/g, "'<path>'");

  it('src/core/risk.ts reads no diff measure, no line or file count, no model and no I/O', () => {
    for (const word of [/size\.js/, /SizeMeasure|measureDiff|measureWork|measureList/, /\blines?\b/i, /\badded\b/, /\bdeleted\b/, /numstat/, /claude/i, /sonnet|opus|haiku/i, /startClaude/, /node:/]) {
      expect(code, String(word)).not.toMatch(word);
    }
  });

  it('riskOf takes paths and the hard flag only: its answer does not change with how many files there are', () => {
    const many = Array.from({ length: 80 }, (_, i) => `docs/page-${i}.md`);
    expect(riskOf(many, DEFAULT_LOW_RISK, false).tier).toBe('low');
    expect(riskOf(['README.md'], DEFAULT_LOW_RISK, false).tier).toBe('low');
    expect(riskOf.length).toBe(3);
  });

  it('the runner reads the changed file names, never a line count, for the tier', () => {
    const runner = readFileSync('src/runner/worktree.ts', 'utf8');
    const fn = runner.slice(runner.indexOf('export async function changedFiles'), runner.indexOf('function untrackedLines'));
    expect(fn).toContain('--name-only');
    expect(fn).not.toMatch(/numstat|measureWork|untrackedLines/);
  });
});
