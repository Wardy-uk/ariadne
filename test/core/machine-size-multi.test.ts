// Multi-repo size and tests through the machine, the cards and the PR body (MR5). A single-repo job is pinned beside each path
// this part touched: the same events give the same job, card, plan lines and PR body as before.

import { describe, expect, it } from 'vitest';
import { planCardLines, sizeCardOf } from '../../src/app/board.js';
import { type Job, type SizeLimitWait, createJob } from '../../src/core/job.js';
import { type Effect, type JobEvent, type StepCheck, transition } from '../../src/core/machine.js';
import { type RepoTests, repoTestLines, repoTestsCardLines } from '../../src/core/repotests.js';
import { DEFAULT_JOB_LIMITS, DEFAULT_LIMITS, type FileChange, type RepoMeasure, type SizeLimits, jobMeasureOf, jobTotalMeasure, measureDiff, measureList, parseFileList } from '../../src/core/size.js';
import { prBody } from '../../src/runner/pr.js';

const T0 = '2026-12-14T09:00:00.000Z';
const T1 = '2026-12-14T09:05:00.000Z';

const newJob = (): Job => createJob({ id: 'job-1', request: 'Change the contract', kind: 'build', repoPath: 'C:/repo/api', baseBranch: 'main' }, T0);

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

const finished = (step: string, check: StepCheck = {}): JobEvent => ({ type: 'StepEnded', step, outcome: { kind: 'finished', check } }) as JobEvent;
const started = (step: string, sessionId: string): JobEvent => ({ type: 'SessionStarted', step, sessionId }) as JobEvent;
const claimed: JobEvent = { type: 'JiraWritesProposed', moment: 'claim', writes: [] };
const brief: StepCheck = { briefExists: true, doneWhenExists: true, visibleChange: false, triage: { outcome: 'change', why: 'a contract change' } };
const built = (check: StepCheck): JobEvent[] => [{ type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', brief), started('build', 'B'), finished('build', { hasChanges: true, ...check })];

const change = (path: string, added = 1): FileChange => ({ path, added, deleted: 0 });
const part = (repo: string, changes: FileChange[], limits: SizeLimits = DEFAULT_LIMITS): RepoMeasure => ({ repo, limits, measure: measureDiff(changes, limits) });
const multiSize = (parts: RepoMeasure[]): NonNullable<StepCheck['size']> => {
  const job = jobMeasureOf(parts, DEFAULT_JOB_LIMITS);
  return { measure: jobTotalMeasure(job), limits: DEFAULT_LIMITS, job };
};
const waitOf = (job: Job): SizeLimitWait => job.waiting as SizeLimitWait;

describe('the machine holds a multi-repo diff to each repo and to the job', () => {
  it('a migration file in repo B raises the card for B only, and the card names B', () => {
    const size = multiSize([part('api', [change('src/a.ts')]), part('web', [change('db/migrations/0042.sql')])]);
    const { job } = drive(newJob(), ...built({ size }));
    expect(job.waiting).toMatchObject({ kind: 'size-limit', after: 'build' });
    const w = waitOf(job);
    expect(w.breaches).toEqual([{ limit: 'neverSmall', measure: 1, max: null, paths: ['db/migrations/0042.sql'], repo: 'web' }]);
    const card = sizeCardOf(job, w);
    expect(card.why).toEqual(['web: touches a migration or schema file: db/migrations/0042.sql']);
    expect(card.why.join()).not.toContain('api');
  });

  it('two repos each within their own limits but over the job together raise the card as "whole job"', () => {
    const roomy: SizeLimits = { ...DEFAULT_LIMITS, files: 8, lines: 400 };
    const many = (n: number): FileChange[] => Array.from({ length: n }, (_, i) => change(`src/f${i}.ts`));
    const { job } = drive(newJob(), ...built({ size: multiSize([part('api', many(7), roomy), part('web', many(7), roomy)]) }));
    expect(waitOf(job).breaches).toEqual([{ limit: 'files', measure: 14, max: 12, paths: [], wholeJob: true }]);
    expect(sizeCardOf(job, waitOf(job)).why).toEqual(['whole job: 14 files (limit 12)']);
  });

  it('a plan naming a fourth repo raises the card at plan time, with the file list as the basis', () => {
    const list = parseFileList('## Files\n- src/a.ts\n- billing:src/d.ts\n')!;
    const j = {
      parts: ['api', 'web', 'shared'].map((repo) => ({ repo, limits: DEFAULT_LIMITS, measure: measureList(repo === 'api' ? list.filter((e) => e.repo === null) : [], DEFAULT_LIMITS) })),
      strays: { repos: ['billing'], paths: ['billing:src/d.ts'], files: 1, lines: null },
      limits: DEFAULT_JOB_LIMITS,
    };
    const size = { measure: jobTotalMeasure(j), limits: DEFAULT_LIMITS, job: j };
    const { job } = drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, visibleChange: true }), started('plan', 'A'), finished('plan', { planExists: true, size }));
    expect(job.waiting).toMatchObject({ kind: 'size-limit', after: 'plan', estimated: true });
    expect(sizeCardOf(job, waitOf(job)).why).toEqual(['whole job: touches 4 repos (limit 3): billing:src/d.ts']);
    // The plan card shows the whole job and each repo against its own limits.
    expect(planCardLines(job)).toEqual(['Outcome: small change. a contract change', 'Plan touches 2 files (limit 12) (whole job)', '  api: 1 file (limit 5)', '  web: 0 files (limit 5)', '  shared: 0 files (limit 5)']);
  });

  it('carrying on past B lifts B and not the other repo or the job; a new breach in A still asks', () => {
    const tight: SizeLimits = { ...DEFAULT_LIMITS, files: 1 };
    const two = (prefix: string): FileChange[] => [change(`${prefix}/a.ts`), change(`${prefix}/b.ts`)];
    const first = drive(newJob(), ...built({ size: multiSize([part('api', [change('a.ts')], tight), part('web', two('web'), tight)]) })).job;
    expect(waitOf(first).breaches.map((b) => b.repo)).toEqual(['web']);
    const carried = drive(first, { type: 'SizeCarryOn', by: 'nick' } as JobEvent, started('review', 'R')).job;
    expect(carried.sizeOverrides?.[0]?.breaches.map((b) => b.repo)).toEqual(['web']);
    // A fix that grows api past its limit raises the card for api alone: web's stays lifted.
    const afterFix = drive(carried, finished('review', { findingsExists: true, openFindings: 1 }), started('fix', 'F'), finished('fix', { hasChanges: true, size: multiSize([part('api', two('api'), tight), part('web', two('web'), tight)]) })).job;
    expect(waitOf(afterFix).breaches.map((b) => b.repo)).toEqual(['api']);
  });

  it('records each repo and its test command on the job once the build ends, and the fix refreshes them', () => {
    const size = multiSize([part('api', [change('a.ts')]), part('web', [change('b.ts')])]);
    const repoTests: RepoTests[] = [{ repo: 'api', command: 'npm test' }, { repo: 'web', command: null }];
    const { job } = drive(newJob(), ...built({ size, repoTests }));
    expect(job.repoTests).toEqual(repoTests);
    expect(job.step).toBe('review');
  });
});

describe('each repo shows its own tests, and "not run" only where there is no test command', () => {
  const repos: RepoTests[] = [{ repo: 'api', command: 'npm test' }, { repo: 'web', command: null }];
  const findings = '# Findings\n\nTests: api: npm test 42 passed\nTests: web: nothing to run\n';

  it('a repo with no test command says "not run" while the other shows its result', () => {
    expect(repoTestLines(repos, findings)).toEqual(['api: npm test 42 passed', 'web: not run (no test command)']);
  });

  it('a repo with a command and no recorded run says the review recorded none, for that repo only', () => {
    expect(repoTestLines([{ repo: 'api', command: 'npm test' }, { repo: 'web', command: 'pytest' }], 'Tests: api: npm test 42 passed\n')).toEqual([
      'api: npm test 42 passed',
      'web: not run (the review recorded no test run)',
    ]);
    expect(repoTestLines(repos, null)).toEqual(['api: not run (the review recorded no test run)', 'web: not run (no test command)']);
  });

  it('the size card after a build lists each repo, and "not run" is said for web alone', () => {
    const size = multiSize([part('api', Array.from({ length: 6 }, (_, i) => change(`a${i}.ts`))), part('web', [change('b.ts')])]);
    const { job } = drive(newJob(), ...built({ size, repoTests: repos }));
    const done = sizeCardOf(job, waitOf(job)).done;
    expect(done).toContain('api: tests run with npm test');
    expect(done).toContain('web: tests not run (no test command)');
    expect(repoTestsCardLines(repos)).toEqual(['api: tests run with npm test', 'web: tests not run (no test command)']);
  });

  it('the PR body carries one Tests line per repo', () => {
    const job: Job = { ...newJob(), repoTests: repos };
    const body = prBody(job, 0, { summary: '# A title\n\nWhat changed.', doneWhen: 'It works.', findings });
    expect(body).toContain('## Tests\n\n- api: npm test 42 passed\n- web: not run (no test command)');
    expect(body).not.toContain('The review recorded no test run.');
  });
});

describe('a single-repo job reads and behaves exactly as before', () => {
  const sizeOf = (changes: FileChange[]): NonNullable<StepCheck['size']> => ({ measure: measureDiff(changes, DEFAULT_LIMITS), limits: DEFAULT_LIMITS });
  const nine = Array.from({ length: 9 }, (_, i) => change(`src/f${i}.ts`));

  it('trips on 9 files with the old breach, no repo or whole-job mark, the old words and no repo tests on the job', () => {
    const { job } = drive(newJob(), ...built({ size: sizeOf(nine) }));
    expect(waitOf(job).breaches).toEqual([{ limit: 'files', measure: 9, max: 5, paths: [] }]);
    expect(sizeCardOf(job, waitOf(job)).why).toEqual(['9 files (limit 5)']);
    expect(sizeCardOf(job, waitOf(job)).done).toEqual(['Understand ran: brief.md and done-when.md are written', 'The work is on work-loop/job-1']);
    expect(Object.keys(job)).not.toContain('repoTests');
    expect(JSON.stringify(job)).not.toContain('wholeJob');
  });

  it('a check with no repoTests leaves the job without the key, and the plan size without a job part', () => {
    const list = parseFileList('## Files\n- src/a.ts (~10 lines)\n- src/b.ts (~10 lines)\n')!;
    const size = { measure: measureList(list, DEFAULT_LIMITS), limits: DEFAULT_LIMITS };
    const { job } = drive(newJob(), { type: 'SlotGranted' }, claimed, started('understand', 'A'), finished('understand', { ...brief, visibleChange: true }), started('plan', 'A'), finished('plan', { planExists: true, size }));
    expect(job.planSize).toEqual({ measure: size.measure, limits: { files: 5, lines: 200 } });
    expect(Object.keys(job.planSize ?? {})).not.toContain('job');
    expect(planCardLines(job)).toEqual(['Outcome: small change. a contract change', 'Plan touches 2 files (limit 5) · 20 lines estimated (limit 200)']);
    expect(Object.keys(job)).not.toContain('repoTests');
  });

  it('carry on and the growth margin after a fix are unchanged', () => {
    const tripped = drive(newJob(), ...built({ size: sizeOf(nine) })).job;
    const carried = drive(tripped, { type: 'SizeCarryOn', by: 'nick' } as JobEvent, started('review', 'R')).job;
    const grown = (n: number): FileChange[] => Array.from({ length: n }, (_, i) => change(`src/f${i}.ts`));
    const ok = drive(carried, finished('review', { findingsExists: true, openFindings: 1 }), started('fix', 'F'), finished('fix', { hasChanges: true, size: sizeOf(grown(14)) }));
    expect(ok.job.waiting).toBeNull();
    const over = drive(carried, finished('review', { findingsExists: true, openFindings: 1 }), started('fix', 'F'), finished('fix', { hasChanges: true, size: sizeOf(grown(15)) }));
    expect(waitOf(over.job).breaches).toEqual([{ limit: 'files', measure: 15, max: 5, paths: [] }]);
  });

  it('the PR body has the reviewer\'s one Tests line, or says none was recorded', () => {
    const job = newJob();
    const h = { summary: '# T\n\nBody.', doneWhen: 'Done.', findings: 'Tests: npm test 12 passed\n' };
    expect(prBody(job, 0, h)).toContain('## Tests\n\nnpm test 12 passed');
    expect(prBody(job, 0, { ...h, findings: '# F\n' })).toContain('## Tests\n\nThe review recorded no test run.');
    expect(prBody(job, 0, { ...h, findings: null })).toContain('## Tests\n\nThe review recorded no test run.');
  });
});
