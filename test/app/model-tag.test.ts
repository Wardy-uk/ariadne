// The model and effort a job runs on, drawn on the main screen's cards and on the project screen's and Plans screen's
// job rows (D23 follow-up). Rendered with renderToStaticMarkup, as projects-line.test.ts and tfs-card.test.ts do.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { type ModelTag, boardOf, modelTagsOf } from '../../src/app/board.js';
import { JobCard } from '../../src/app/renderer/Board.js';
import { ModelTagLine } from '../../src/app/renderer/ModelTagLine.js';
import { Plans } from '../../src/app/renderer/Plans.js';
import { ProjectPhases } from '../../src/app/renderer/Projects.js';
import { ProjectScreen } from '../../src/app/renderer/ProjectScreen.js';
import { type Job, createJob } from '../../src/core/job.js';
import { MODEL_DEFAULTS } from '../../src/core/models.js';
import type { PlannedView, ProjectView } from '../../src/core/project.js';
import type { ProjectsView } from '../../src/runner/projects.js';
import type { StepRun } from '../../src/store/store.js';

const AT = '2026-12-14T10:00:00.000Z';
const mk = (over: Partial<Job> = {}): Job => ({ ...createJob({ id: 'job-1', request: 'Fix the export', kind: 'build', repoPath: 'C:/r/neuro', baseBranch: 'main' }, AT), ...over });
let runIds = 0;
const run = (step: StepRun['step'], over: Partial<StepRun> = {}): StepRun => ({
  id: ++runIds,
  jobId: 'job-1',
  step,
  sessionId: `s${runIds}`,
  pid: null,
  startedAt: AT,
  endedAt: AT,
  apiKeySource: 'none',
  outcome: 'finished',
  durationMs: 60_000,
  numTurns: 3,
  costUsd: 0.1,
  claudePath: null,
  claudeVersion: null,
  model: null,
  effort: null,
  modelUsed: null,
  ...over,
});

/** The one card `boardOf` draws for the job, with the tags from `runs`, as the window draws it. */
function card(job: Job, runs: StepRun[]): string {
  const tags = modelTagsOf([job], runs, MODEL_DEFAULTS);
  const k = boardOf([job], Date.parse(AT), new Set(), [], tags).columns.flatMap((c) => c.cards)[0]!;
  return renderToStaticMarkup(createElement(JobCard, { card: k, state: { jobs: [job] }, open: () => {} }));
}

const RUNNING = { stage: 'building', step: 'build', running: true } as const;

describe('the model line on a job card', () => {
  it("a running job's card shows its step's model and effort in the live style (check 1)", () => {
    const html = card(mk(RUNNING), [run('build', { model: 'sonnet', effort: 'high', endedAt: null, outcome: null })]);
    expect(html).toContain('<span class="card-line card-model live"><span class="model-text">build · Sonnet, high</span></span>');
    expect(html).not.toContain('muted');
  });

  it("a waiting or finished job's card shows its last step's in the muted style (check 2)", () => {
    const last = run('review', { model: 'opus', effort: 'high' });
    const waiting = card(mk({ stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } }), [last]);
    const done = card(mk({ stage: 'done', step: null }), [last]);
    for (const html of [waiting, done]) expect(html).toContain('<span class="card-line card-model muted"><span class="model-text">review · Opus, high</span></span>');
  });

  it('a Hard job\'s card says Hard, running or not; another job\'s does not (check 3)', () => {
    const running = card(mk({ ...RUNNING, hard: true }), [run('build', { model: 'opus', effort: 'high', endedAt: null, outcome: null })]);
    const idle = card(mk({ stage: 'review', step: 'review', hard: true, stopped: { reason: 'review failed' } }), [run('review', { model: 'opus', effort: 'high' })]);
    for (const html of [running, idle]) expect(html).toContain('<span class="badge hard"');
    expect(running).toContain('>Hard</span>');
    expect(card(mk(RUNNING), [run('build', { model: 'sonnet', effort: 'high', endedAt: null })])).not.toContain('Hard');
  });

  it('a model claude reported other than the one passed is the one shown, with a tooltip (check 4)', () => {
    const html = card(mk(RUNNING), [run('build', { model: 'sonnet', effort: 'high', modelUsed: 'claude-opus-5-5', endedAt: null, outcome: null })]);
    expect(html).toContain('title="ARIADNE asked for sonnet, high; claude ran claude-opus-5-5"');
    expect(html).toContain('build · claude-opus-5-5, high');
    // The same model under its full name: the passed one, no tooltip on the line.
    const same = card(mk(RUNNING), [run('build', { model: 'sonnet', effort: 'high', modelUsed: 'claude-sonnet-5-5', endedAt: null, outcome: null })]);
    expect(same).toContain('build · Sonnet, high');
    expect(same).not.toContain('ARIADNE asked for');
  });

  it("a job with no run yet shows its next step's, labelled next (check 5)", () => {
    expect(card(mk(), [])).toContain('<span class="model-text">next · understand · Sonnet, medium</span>');
    expect(card(mk({ kind: 'plan-phase' }), [])).toContain('next · plan-phase · Sonnet, medium');
  });

  it('a card from a host that gives no tags draws without a model line and never throws (check 7)', () => {
    const k = boardOf([mk()], Date.parse(AT)).columns.flatMap((c) => c.cards)[0]!;
    const html = renderToStaticMarkup(createElement(JobCard, { card: k, state: { jobs: [mk()] }, open: () => {} }));
    expect(html).toContain('Fix the export');
    expect(html).not.toContain('card-model');
  });

  it('the line is its own element after the meta line and before the wait, so the wait keeps its place', () => {
    const j = mk({ stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } });
    const html = card(j, [run('understand', { model: 'sonnet', effort: 'medium' })]);
    expect(html.indexOf('card-meta')).toBeLessThan(html.indexOf('card-model'));
    expect(html.indexOf('card-model')).toBeLessThan(html.indexOf('card-wait'));
  });
});

describe('ModelTagLine', () => {
  const tag = (over: Partial<ModelTag> = {}): ModelTag => ({ text: 'build · Sonnet, high', tone: 'live', next: false, hard: false, title: null, ...over });

  it('draws the text, the tone, the Hard badge and the tooltip only when they apply', () => {
    expect(renderToStaticMarkup(createElement(ModelTagLine, { tag: tag() }))).toBe('<span class="card-line card-model live"><span class="model-text">build · Sonnet, high</span></span>');
    const full = renderToStaticMarkup(createElement(ModelTagLine, { tag: tag({ tone: 'muted', hard: true, title: 'ARIADNE asked for sonnet; claude ran x' }), className: 'planned-model' }));
    expect(full).toContain('class="planned-model muted"');
    expect(full).toContain('title="ARIADNE asked for sonnet; claude ran x"');
    expect(full).toContain('>Hard</span>');
  });
});

describe('the same line on the project screen and Plans (check 6)', () => {
  const planned = (id: string, over: Partial<PlannedView> = {}): PlannedView => ({
    id,
    request: `Do ${id}`,
    repo: 'work-loop',
    doneWhen: `${id} is done`,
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
  const project: ProjectView = {
    name: 'ARIADNE',
    goal: 'Run dev jobs',
    file: 'ariadne.json',
    keepGoing: false,
    phases: [
      {
        name: 'Phase 1',
        progress: { name: 'Phase 1', planned: 1, running: 1, merged: 1, wont: 0 },
        jobs: [
          planned('B1', { state: 'running', jobId: 'job-b1', jobStage: 'building', movable: false }),
          planned('B2', { state: 'merged', jobId: 'job-b2', jobStage: 'done', movable: false }),
          planned('B3', { state: 'offered' }),
        ],
      },
    ],
  };
  const tags: Record<string, ModelTag> = {
    'job-b1': { text: 'build · Sonnet, high', tone: 'live', next: false, hard: true, title: null },
    'job-b2': { text: 'review · Opus, high', tone: 'muted', next: false, hard: false, title: 'ARIADNE asked for opus, high; claude ran claude-sonnet-5-5' },
  };
  const rowOf = (html: string, id: string): string => {
    const start = html.indexOf(`>${id}</span>`);
    const next = html.indexOf('<li', start);
    return html.slice(start, next === -1 ? undefined : next);
  };

  it("a started job's row shows its tag as its card does; an unstarted planned job shows none", () => {
    const html = renderToStaticMarkup(createElement(ProjectPhases, { project, open: () => {}, tags }));
    expect(rowOf(html, 'B1')).toContain('<span class="planned-model live"><span class="model-text">build · Sonnet, high</span><span class="badge hard"');
    expect(rowOf(html, 'B2')).toContain('class="planned-model muted"');
    expect(rowOf(html, 'B2')).toContain('title="ARIADNE asked for opus, high; claude ran claude-sonnet-5-5"');
    expect(rowOf(html, 'B2')).not.toContain('Hard');
    expect(rowOf(html, 'B3')).not.toContain('planned-model');
  });

  it('the project screen and the Plans screen pass the tags down', () => {
    const screen = renderToStaticMarkup(createElement(ProjectScreen, { project, jobs: [], open: () => {}, back: () => {}, tags }));
    expect(screen).toContain('build · Sonnet, high');
    expect(screen).toContain('review · Opus, high');
    const view: ProjectsView = { projects: [project], errors: [] };
    const plans = renderToStaticMarkup(createElement(Plans, { projects: view, open: () => {}, openProject: () => {}, tags }));
    expect(plans).toContain('build · Sonnet, high');
    expect(plans).toContain('review · Opus, high');
  });

  it('without tags both draw as before, with no model line and no error (check 7)', () => {
    const rows = renderToStaticMarkup(createElement(ProjectPhases, { project, open: () => {} }));
    const view: ProjectsView = { projects: [project], errors: [] };
    const plans = renderToStaticMarkup(createElement(Plans, { projects: view, open: () => {}, openProject: () => {} }));
    for (const html of [rows, plans]) {
      expect(html).toContain('B1');
      expect(html).not.toContain('planned-model');
    }
  });
});
