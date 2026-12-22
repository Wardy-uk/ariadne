// The report ARIADNE sends NEURO: only titles, states, waits and links, cut and scrubbed to N1's rules, with only the
// waits the phone may answer in `waits`.

import { describe, expect, it } from 'vitest';
import { checkReport, currentWaits, fit, ID_RULE, type Report, reportOf, scrub } from '../../src/app/report.js';
import { type Deploy, type JiraWrite, type Job, createJob } from '../../src/core/job.js';
import type { PlannedView, ProjectView } from '../../src/core/project.js';
import type { StepRun } from '../../src/store/store.js';

const NOW = '2026-12-13T10:00:00.000Z';
const COPY = { id: 'laptop', name: 'The laptop' };

const job = (id: string, over: Partial<Job> = {}): Job => ({
  ...createJob({ id, request: `REQUEST-MARKER of ${id}`, kind: 'build', repoPath: 'C:/r/demo', baseBranch: 'main' }, NOW),
  title: `Title of ${id}`,
  ...over,
});

let nextRun = 1;
const run = (jobId: string, step: StepRun['step'], over: Partial<StepRun> = {}): StepRun => ({
  id: nextRun++,
  jobId,
  step,
  sessionId: 's',
  pid: null,
  startedAt: '2026-12-13T09:00:00.000Z',
  endedAt: '2026-12-13T09:10:00.000Z',
  apiKeySource: 'none',
  outcome: 'finished',
  durationMs: null,
  numTurns: null,
  costUsd: null,
  claudePath: null,
  claudeVersion: null,
  model: null,
  effort: null,
  modelUsed: null,
  ...over,
});

const planned = (id: string, over: Partial<PlannedView> = {}): PlannedView => ({
  id,
  request: `Planned ${id}: do the thing`,
  repo: 'demo',
  doneWhen: 'it is done',
  dependsOn: [],
  kind: 'job',
  cloneUrl: null,
  questions: [],
  done: null,
  state: 'offered',
  waitsOn: [],
  skipped: false,
  problem: null,
  error: null,
  jobId: null,
  jobStage: null,
  endedReason: null,
  moscow: 'should',
  movable: true,
  ...over,
});

const project = (name: string, over: Partial<ProjectView> = {}): ProjectView => ({
  name,
  goal: 'GOAL-MARKER the project goal',
  file: 'C:/data/projects/p.json',
  keepGoing: true,
  phases: [
    {
      name: 'Phase 1',
      progress: { name: 'Phase 1', planned: 1, running: 0, merged: 2, wont: 0 },
      jobs: [planned('A1', { state: 'merged' }), planned('A2', { state: 'merged' }), planned('A3')],
    },
  ],
  ...over,
});

const report = (jobs: Job[], runs: StepRun[] = [], projects: ProjectView[] = []): Report =>
  reportOf({ copy: COPY, jobs, runsOf: (id) => runs.filter((r) => r.jobId === id), projects });

const approval = { id: 'a1b2c3d4', tool: 'Bash', summary: 'SUMMARY-MARKER rm -rf build', description: 'DESC-MARKER cleans', reason: 'REASON-MARKER' };
const jiraWrite: JiraWrite = { id: 'w1', ticket: 'ND-1', kind: 'transition', value: 'In Progress', comment: null, title: 'Move ND-1', state: 'proposed', result: null };
const deploy = (over: Partial<Deploy> = {}): Deploy => ({ sha: 'abcdef1234567', repo: 'work-loop', restart: true, state: 'asking', steps: [], log: null, error: null, waitingFor: null, ...over });

describe('the report holds only titles, states, waits and links', () => {
  const jobs = [
    job('job-aaa001', { stage: 'building', step: 'build', running: true, approvals: [approval], summary: 'JOBSUMMARY-MARKER' }),
    job('job-aaa002', { stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } }),
    job('job-aaa003', { stage: 'review', step: 'review', stopped: { reason: 'STOPPED-MARKER exit 1 at C:/r/demo/src' } }),
    job('job-aaa004', { title: null, stage: 'queued' }),
    job('job-aaa005', { stage: 'pr', prUrl: 'https://github.com/o/r/pull/7' }),
  ];
  const runs = [run('job-aaa001', 'build', { endedAt: null, outcome: null, startedAt: '2026-12-13T09:50:00.000Z' })];
  const r = report(jobs, runs, [project('Phone')]);
  const body = JSON.stringify(r);

  it('never carries the request, the approval command, a stop reason, a summary or a project goal', () => {
    for (const marker of ['REQUEST-MARKER', 'SUMMARY-MARKER', 'DESC-MARKER', 'REASON-MARKER', 'STOPPED-MARKER', 'JOBSUMMARY-MARKER', 'GOAL-MARKER']) {
      expect(body, marker).not.toContain(marker);
    }
    // A job with no title yet is named without its request.
    expect(r.jobs.find((j) => j.id === 'job-aaa004')?.title).toBe('New job in demo (no title yet)');
  });

  it('has exactly N1\'s keys at every level, every one present, null where empty', () => {
    expect(Object.keys(r)).toEqual(['copy', 'jobs', 'waits', 'projects', 'repos', 'goals']);
    expect(r.goals).toEqual([]);
    expect(Object.keys(r.copy)).toEqual(['id', 'name']);
    for (const j of r.jobs) expect(Object.keys(j)).toEqual(['id', 'title', 'stage', 'step', 'stepSince', 'prUrl', 'paused']);
    for (const w of r.waits) {
      expect(Object.keys(w)).toEqual(['id', 'jobId', 'kind', 'question', 'answers']);
      for (const a of w.answers) expect(Object.keys(a)).toEqual(['id', 'label', 'note']);
    }
    for (const p of r.projects) expect(Object.keys(p)).toEqual(['name', 'phase', 'merged', 'total', 'nextOffered', 'keepGoing', 'repos']);
    const queued = r.jobs.find((j) => j.id === 'job-aaa004');
    expect(queued).toEqual({ id: 'job-aaa004', title: 'New job in demo (no title yet)', stage: 'Queued', step: null, stepSince: NOW, prUrl: null, paused: false });
    expect(checkReport(r)).toBeNull();
  });

  it('gives each job its title, stage, step, since when, and PR link', () => {
    expect(r.jobs.find((j) => j.id === 'job-aaa001')).toMatchObject({ title: 'Title of job-aaa001', stage: 'Building', step: 'Build', stepSince: '2026-12-13T09:50:00.000Z' });
    expect(r.jobs.find((j) => j.id === 'job-aaa005')).toMatchObject({ stage: 'PR', prUrl: 'https://github.com/o/r/pull/7' });
    expect(r.projects).toEqual([{ name: 'Phone', phase: 'Phase 1', merged: 2, total: 3, nextOffered: 'Planned A3: do the thing', keepGoing: true, repos: ['demo'] }]);
  });

  it('leaves out cleared jobs', () => {
    const cleared = report([job('job-ccc001', { stage: 'done', cleared: { at: NOW, auto: false } })]);
    expect(cleared.jobs).toEqual([]);
  });
});

describe("the report fits N1's limits, so NEURO never refuses it whole", () => {
  it('cuts a long title, question, step and stage, and drops a link that is not http(s)', () => {
    const long = job('job-bbb001', {
      title: 'word '.repeat(100),
      stage: 'building',
      step: 'build',
      waiting: { kind: 'question', text: 'Which one should it be? '.repeat(45) },
      prUrl: 'git@github.com:o/r.git',
    });
    const deploying = job('job-bbb002', { stage: 'done', deploy: deploy({ restart: false, repo: 'a-repo-with-a-really-long-name-that-goes-on-and-on-forever' }) });
    const file = job('job-bbb003', { stage: 'pr', prUrl: 'file:///C:/x' });
    const r = report([long, deploying, file]);
    const j = r.jobs.find((x) => x.id === 'job-bbb001');
    expect(j?.title.length).toBeLessThanOrEqual(120);
    expect(j?.prUrl).toBeNull();
    expect(r.jobs.find((x) => x.id === 'job-bbb003')?.prUrl).toBeNull();
    expect(r.waits[0]?.question.length).toBeLessThanOrEqual(300);
    const d = r.jobs.find((x) => x.id === 'job-bbb002');
    expect(d?.step?.length).toBeLessThanOrEqual(60);
    expect(d?.step).toMatch(/on the laptop$|…$/);
    for (const x of r.jobs) expect(x.stage.length).toBeLessThanOrEqual(60);
    expect(checkReport(r)).toBeNull();
  });

  it('gives each kind of wait exactly the answers N1 allows, with ids it takes', () => {
    const jobs = [
      job('job-ddd001', { stage: 'building', step: 'build', running: true, approvals: [approval] }),
      job('job-ddd002', { stage: 'building', step: 'build', waiting: { kind: 'question', text: 'Which file?' } }),
      job('job-ddd003', { stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } }),
    ];
    const r = report(jobs, [run('job-ddd003', 'understand'), run('job-ddd003', 'plan')]);
    const byJob = (id: string) => r.waits.find((w) => w.jobId === id);
    expect(byJob('job-ddd001')).toEqual({
      id: 'approval-a1b2c3d4',
      jobId: 'job-ddd001',
      kind: 'yes-no',
      question: "Let this step run a command it isn't cleared for?",
      answers: [
        { id: 'approve', label: 'Yes', note: false },
        { id: 'deny', label: 'No', note: false },
      ],
    });
    expect(byJob('job-ddd002')).toMatchObject({ id: 'job-ddd002.question.0', kind: 'text', question: 'Which file?', answers: [{ id: 'answer', label: 'Answer', note: true }] });
    expect(byJob('job-ddd003')).toMatchObject({
      id: 'job-ddd003.plan.2',
      kind: 'plan',
      answers: [
        { id: 'plan-ok', label: 'OK', note: false },
        { id: 'send-back', label: 'Send it back', note: true },
      ],
    });
    for (const w of r.waits) expect(w.id).toMatch(ID_RULE);
    for (const j of r.jobs) expect(j.id).toMatch(ID_RULE);
    expect(checkReport(r)).toBeNull();
  });

  it("checkReport refuses what N1 would: a field outside the contract, a missing key, a wrong answer set", () => {
    const r = report([job('job-eee001', { stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } })]);
    expect(checkReport({ ...r, extra: 1 })).toMatch(/outside the contract/);
    const { paused: _paused, ...noPaused } = r.jobs[0] as Report['jobs'][number];
    expect(checkReport({ ...r, jobs: [noPaused] })).toMatch(/missing paused/);
    const wait = r.waits[0] as Report['waits'][number];
    expect(checkReport({ ...r, waits: [{ ...wait, answers: [{ id: 'plan-ok', label: 'OK', note: false }] }] })).toMatch(/plan wait/);
  });

  it('leaves out a project whose name N1 would refuse, and never sends a name twice', () => {
    const r = report([], [], [project('x'.repeat(61)), project('Phone'), project('Phone')]);
    expect(r.projects.map((p) => p.name)).toEqual(['Phone']);
    expect(report([], [], [project('Empty', { phases: [] })]).projects).toEqual([
      { name: 'Empty', phase: null, merged: 0, total: 0, nextOffered: null, keepGoing: true, repos: [] },
    ]);
  });
});

describe('secret-looking text is hidden', () => {
  const token = `ghp_${'A1b2C3d4E5'.repeat(3)}abcdef`;

  it('replaces a GitHub token in a title and a password in a question, and sends neither', () => {
    expect(token).toHaveLength(40);
    const r = report([
      job('job-fff001', { title: `Rotate ${token} today`, stage: 'building', step: 'build', waiting: { kind: 'question', text: 'Use password=hunter2 for the test login?' } }),
    ]);
    const body = JSON.stringify(r);
    expect(body).not.toContain(token);
    expect(body).not.toContain('hunter2');
    expect(r.jobs[0]?.title).toBe('Rotate [hidden] today');
    expect(r.waits[0]?.question).toBe('Use password=[hidden] for the test login?');
    expect(checkReport(r)).toBeNull();
  });

  it('still hides a random key whose base64 holds a few / - or _ (an AWS secret key, a base64url token)', () => {
    for (const secret of [
      'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', // AWS's own documented example secret access key
      'Q3x9_pLm2Rt8-Vb4Kw1z_Hn6Jc0Ys5-Df7Ga3Uq9Xe2', // 43-character base64url, like an opaque token
    ]) {
      expect(scrub(`rotate ${secret} today`), secret).toBe('rotate [hidden] today');
    }
  });

  it('keeps paths made of words, camel case and numbers', () => {
    for (const path of [
      'PropertyTechnology/briefyourmarket-api/pull/123',
      'nurtur/BriefYourMarket/_git/IdentityServer/pullrequest/4567',
      'src/app/renderer/MergeControl/useMergeQuestion/v2',
    ]) {
      expect(scrub(path), path).toBe(path);
    }
  });

  it('scrubs the usual kinds of key', () => {
    for (const secret of [
      `github_pat_${'x'.repeat(30)}`,
      `sk-${'a'.repeat(30)}`,
      'xoxb-1234567890-abcdef',
      'AKIAABCDEFGHIJKLMNOP',
      'f'.repeat(40),
      `${'Ab9+'.repeat(12)}==`,
    ]) {
      expect(scrub(`before ${secret} after`), secret).toBe('before [hidden] after');
    }
    expect(scrub('token: abc123 and secret="x y"')).toBe('token: [hidden] and secret=[hidden]');
    expect(fit('a\nb   c', 60)).toBe('a b c');
  });
});

describe('only the waits the phone may answer are waits', () => {
  it('an approval, a question, a plan and a phase plan are waits', () => {
    const jobs = [
      job('job-ggg001', { stage: 'building', step: 'build', running: true, approvals: [approval] }),
      job('job-ggg002', { stage: 'building', step: 'build', waiting: { kind: 'question', text: 'Which?' } }),
      job('job-ggg003', { stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } }),
      job('job-ggg004', { kind: 'plan-phase', stage: 'plan', step: 'plan-phase', planning: { project: 'Phone', brief: 'C:/b.md' }, waiting: { kind: 'approve-phase', state: 'asking', error: null } }),
      job('job-ggg005', { kind: 'plan-phase', stage: 'plan', step: 'plan-phase', planning: { project: 'Phone', brief: 'C:/b.md' }, waiting: { kind: 'approve-phase', state: 'failed', error: 'disk full at C:/x' } }),
    ];
    const r = report(jobs);
    expect(r.waits.map((w) => [w.jobId, w.kind])).toEqual([
      ['job-ggg001', 'yes-no'],
      ['job-ggg002', 'text'],
      ['job-ggg003', 'plan'],
      ['job-ggg004', 'plan'],
      ['job-ggg005', 'plan'],
    ]);
    expect(r.waits.find((w) => w.jobId === 'job-ggg005')?.id).toBe('job-ggg005.phase-retry.0');
    expect(JSON.stringify(r)).not.toContain('disk full');
  });

  it('a Jira write, open the PR, findings, a deploy, Restart ARIADNE, a new remote, a repo found and a stop stay on the laptop', () => {
    const laptopOnly: Job[] = [
      job('job-hhh001', { stage: 'building', jiraWrites: [jiraWrite] }),
      job('job-hhh002', { stage: 'review', step: 'review', waiting: { kind: 'open-pr' } }),
      job('job-hhh003', { stage: 'review', step: 'recheck', waiting: { kind: 'findings-remain', openFindings: 2 } }),
      job('job-hhh004', { stage: 'done', deploy: deploy({ restart: false }) }),
      job('job-hhh005', { stage: 'done', deploy: deploy({ restart: true }) }),
      job('job-hhh006', {
        stage: 'queued',
        waiting: { kind: 'create-remote', state: 'asking', error: null, name: 'demo', host: 'github', owner: 'Wardy-uk', repoKind: 'personal', starter: 'empty' },
      }),
      job('job-hhh007', { kind: 'investigate', stage: 'understanding', step: 'understand', waiting: { kind: 'repo-found', repo: 'demo', why: 'it is there' } }),
      job('job-hhh008', { stage: 'building', step: 'build', stopped: { reason: 'exit 1' } }),
      job('job-hhh009', { stage: 'pr', step: 'check-pr', waiting: { kind: 'pr-found', prUrl: null, branchPushed: true } }),
    ];
    const r = report(laptopOnly);
    expect(r.waits).toEqual([]);
    expect(r.jobs).toHaveLength(laptopOnly.length);
    const step = (id: string) => r.jobs.find((j) => j.id === id)?.step;
    expect(step('job-hhh001')).toBe('Jira write: on the laptop');
    expect(step('job-hhh002')).toBe('open the PR?: on the laptop');
    expect(step('job-hhh005')).toBe('Restart ARIADNE with abcdef1?: on the laptop');
    expect(step('job-hhh008')).toBe('Stopped: on the laptop');
    for (const j of r.jobs) expect(j.step).toMatch(/on the laptop$/);
    expect(checkReport(r)).toBeNull();
  });

  it('sends an ordinary PR link on GitHub or Azure DevOps, not only a short one', () => {
    const links = [
      'https://github.com/PropertyTechnology/briefyourmarket-api/pull/123',
      'https://dev.azure.com/nurtur/BriefYourMarket/_git/IdentityServer/pullrequest/4567',
    ];
    const r = report(links.map((prUrl, i) => job(`job-jjj00${i}`, { stage: 'pr', prUrl })));
    expect(r.jobs.map((j) => j.prUrl)).toEqual(links);
  });

  it('keeps a title naming a path, and still hides a key in a link', () => {
    expect(scrub('Fix src/runner/destinations/report-builder/index.ts')).toBe('Fix src/runner/destinations/report-builder/index.ts');
    const r = report([job('job-kkk001', { stage: 'pr', prUrl: `https://example.com/pull/1?token=${'a1B2'.repeat(5)}` })]);
    expect(r.jobs[0]?.prUrl).toBeNull();
  });

  it('a plan asked again after being sent back is a new wait', () => {
    const plan = job('job-iii001', { stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } });
    const first = currentWaits([plan], () => 2).map((w) => w.id);
    const again = currentWaits([plan], () => 3).map((w) => w.id);
    expect(first).toEqual(['job-iii001.plan.2']);
    expect(again).toEqual(['job-iii001.plan.3']);
  });
});

describe('an Answer or a Hand off in the report', () => {
  it('reads Answered or Handed off as the step, in Done, and carries neither the finding nor the hand-off text', () => {
    const r = report([
      job('job-ans001', { stage: 'done', outcome: { kind: 'answer', at: NOW, summary: 'FINDING-MARKER 42 members' } }),
      job('job-hnd001', { stage: 'done', outcome: { kind: 'handoff', at: NOW, summary: 'HANDOFF-MARKER too big', limit: '9 files (limit 5)', branch: { name: 'work-loop/job-hnd001', sha: 'abc' } } }),
    ]);
    const byId = Object.fromEntries(r.jobs.map((j) => [j.id, j]));
    expect(byId['job-ans001']).toMatchObject({ stage: 'Done', step: 'Answered' });
    expect(byId['job-hnd001']).toMatchObject({ stage: 'Done', step: 'Handed off' });
    expect(JSON.stringify(r)).not.toContain('MARKER');
  });

  it('a size card is a wait only the laptop answers: no phone wait, and the step says so', () => {
    const tripped = job('job-siz001', {
      stage: 'building',
      step: 'build',
      waiting: { kind: 'size-limit', after: 'build', breaches: [{ limit: 'files', measure: 9, max: 5, paths: [] }] },
    });
    const r = report([tripped]);
    expect(r.waits).toEqual([]);
    expect(r.jobs[0]?.step).toBe('too big for ARIADNE?: on the laptop');
  });
});

describe("the repo names the add-job picker needs (check 10)", () => {
  const phased = (name: string, repos: string[], state: PlannedView['state'] = 'offered'): ProjectView =>
    project(name, {
      phases: [
        {
          name: 'P',
          progress: { name: 'P', planned: state === 'merged' ? 0 : repos.length, running: 0, merged: state === 'merged' ? repos.length : 0, wont: 0 },
          jobs: repos.map((repo, i) => planned(`J${i + 1}`, { repo, state })),
        },
      ],
    });
  const withRepos = (projects: ProjectView[], repos: string[]): Report =>
    reportOf({ copy: COPY, jobs: [], runsOf: () => [], projects, repos });

  it('gives each open project the distinct repo names its jobs use, and [] for a closed one', () => {
    const r = withRepos([phased('Open', ['zeta', 'alpha', 'Alpha', 'zeta']), phased('Closed', ['alpha'], 'merged'), project('Empty', { phases: [] })], []);
    expect(Object.fromEntries(r.projects.map((p) => [p.name, p.repos]))).toEqual({ Open: ['alpha', 'zeta'], Closed: [], Empty: [] });
  });

  it('gives the report every known repo name, sorted and unique, and no path or other repo field', () => {
    const known = [
      { name: 'zeta', path: 'C:\\x\\secret\\zeta', trunk: 'main', setup: 'SETUP-MARKER' },
      { name: 'alpha', path: 'C:\\x\\secret\\alpha' },
      { name: 'zeta', path: 'C:\\y\\zeta' },
    ];
    const r = withRepos([phased('Open', ['alpha'])], known.map((k) => k.name));
    expect(r.repos).toEqual(['alpha', 'zeta']);
    const body = JSON.stringify(r);
    for (const marker of ['secret', 'C:\\\\', 'SETUP-MARKER', 'main']) expect(body, marker).not.toContain(marker);
    expect(checkReport(r)).toBeNull();
  });

  it("has no repos when the caller gives none, and leaves out a name N1 would refuse rather than send a cut one", () => {
    expect(report([]).repos).toEqual([]);
    const r = withRepos([phased('Open', ['x'.repeat(61), 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'ok'])], ['y'.repeat(61), 'fine']);
    expect(r.repos).toEqual(['fine']);
    expect(r.projects[0]?.repos).toEqual(['ok']);
    expect(checkReport(r)).toBeNull();
  });

  it('checkReport takes the new shape and refuses either repos missing, not a list of non-empty strings, or over 60 characters', () => {
    const good = withRepos([phased('Open', ['alpha'])], ['alpha']);
    expect(checkReport(good)).toBeNull();
    const bad = (mutate: (r: Record<string, unknown>) => void): string | null => {
      const copy = JSON.parse(JSON.stringify(good)) as Record<string, unknown>;
      mutate(copy);
      return checkReport(copy);
    };
    const proj = (r: Record<string, unknown>): Record<string, unknown> => (r.projects as Record<string, unknown>[])[0] as Record<string, unknown>;
    expect(bad((r) => delete r.repos)).toMatch(/missing repos/);
    expect(bad((r) => delete proj(r).repos)).toMatch(/projects\[0\] is missing repos/);
    expect(bad((r) => (r.repos = 'alpha'))).toMatch(/repos must be an array/);
    expect(bad((r) => (r.repos = ['']))).toMatch(/repos\[0\] must be a non-empty string/);
    expect(bad((r) => (r.repos = [4]))).toMatch(/repos\[0\] must be a non-empty string/);
    expect(bad((r) => (r.repos = ['x'.repeat(61)]))).toMatch(/longer than 60/);
    expect(bad((r) => (proj(r).repos = [null]))).toMatch(/projects\[0\]\.repos\[0\]/);
    expect(bad((r) => (proj(r).repos = ['x'.repeat(61)]))).toMatch(/longer than 60/);
  });
});
