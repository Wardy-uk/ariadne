// The main screen's project lines (one compact row per project, three at most, then "n more"), the order of the main
// screen, planned jobs' short titles on the project screen, and the Plans screen. Rendered with renderToStaticMarkup,
// as box.test.ts is: the components touch window.workLoop only in their handlers, which the source checks cover.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AppState } from '../../src/app/api.js';
import { BOX_MODE_KEY, HIDE_DONE_KEY, type ModeStorage, hideDoneLabel, loadHideDone, reorderNames, saveHideDone, saveProjectOrder } from '../../src/app/box.js';
import { isProjectJob, moreLabel, projectLineOf, projectLinesOf } from '../../src/app/projectLine.js';
import { Board } from '../../src/app/renderer/Board.js';
import { OpenProject } from '../../src/app/renderer/OpenProject.js';
import { Plans } from '../../src/app/renderer/Plans.js';
import { ProjectScreen } from '../../src/app/renderer/ProjectScreen.js';
import { ProjectPhases, Projects, RowSaid } from '../../src/app/renderer/Projects.js';
import { type Job, createJob, waitsOnYou } from '../../src/core/job.js';
import { type PlannedView, type ProjectView, doneCount, hideDone, stepMove, stepTarget } from '../../src/core/project.js';
import { TITLE_MAX, plannedLine, plannedTitle, shortTitle } from '../../src/core/title.js';
import type { ProjectsView } from '../../src/runner/projects.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8');
const AT = '2026-12-12T10:00:00.000Z';
const B1_REQUEST = 'Add the compact project row to the main screen so that the board stays short';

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

/** ARIADNE: phase 1 "Engine" 3 of 3 merged; phase 2 "Projects" 4 of 9 merged, B1 offered, B2 waiting on B1, B3 running. */
function ariadne(over: Partial<ProjectView> = {}): ProjectView {
  return {
    name: 'ARIADNE',
    goal: 'Run dev jobs as short sessions',
    file: 'ariadne.json',
    keepGoing: true,
    phases: [
      {
        name: 'Engine',
        progress: { name: 'Engine', planned: 0, running: 0, merged: 3, wont: 0 },
        jobs: ['A1', 'A2', 'A3'].map((id) => planned(id, { state: 'merged', jobId: `job-${id}`, jobStage: 'done' })),
      },
      {
        name: 'Projects',
        progress: { name: 'Projects', planned: 4, running: 1, merged: 4, wont: 0 },
        jobs: [
          planned('B1', { state: 'offered', request: B1_REQUEST }),
          planned('B2', { state: 'waiting', dependsOn: ['B1'], waitsOn: ['B1'] }),
          planned('B3', { state: 'running', jobId: 'job-b3', jobStage: 'building' }),
          planned('B4', { state: 'merged', jobId: 'job-b4', jobStage: 'done' }),
        ],
      },
    ],
    ...over,
  };
}
const empty = (name: string, keepGoing = false): ProjectView => ({ name, goal: `Goal of ${name}`, file: `${name.toLowerCase()}.json`, keepGoing, phases: [] });

/** A request no other request contains, long enough to be cut. */
const bigRequest = (project: string, i: number): string => `Planned request ${project}-${i}: make part ${i} of the ${project} work end to end with tests`;

/** A project of `n` planned jobs in one phase: the first merged, the second running, the third offered, the rest waiting. */
function big(name: string, n = 22): ProjectView {
  const jobs = Array.from({ length: n }, (_, i) =>
    planned(`${name[0]}${i}`, {
      request: bigRequest(name, i),
      state: i === 0 ? 'merged' : i === 1 ? 'running' : i === 2 ? 'offered' : 'waiting',
      jobId: i < 2 ? `job-${name}-${i}` : null,
      jobStage: i === 0 ? 'done' : i === 1 ? 'building' : null,
      waitsOn: i > 2 ? [`${name[0]}2`] : [],
    }),
  );
  return { name, goal: `Goal of ${name}`, file: `${name}.json`, keepGoing: false, phases: [{ name: 'Only', progress: { name: 'Only', planned: n - 2, running: 1, merged: 1, wont: 0 }, jobs }] };
}

const job = (id: string, over: Partial<Job> = {}): Job => ({
  ...createJob({ id, request: `Request of ${id}`, kind: 'build', repoPath: 'C:/r/work-loop', baseBranch: 'main' }, AT),
  ...over,
});
/** A planning job for `project`, waiting on its approve-phase gate. */
const planning = (id: string, project: string): Job =>
  job(id, {
    kind: 'plan-phase',
    repoPath: '',
    baseBranch: '',
    title: `Plan ${project}`,
    stage: 'plan',
    planning: { project, brief: 'C:/v/brief.md' },
    waiting: { kind: 'approve-phase', state: 'asking', error: null },
  });

const projectsView = (projects: ProjectView[], errors: ProjectsView['errors'] = []): ProjectsView => ({ projects, errors });
function memory(): ModeStorage & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return { items, getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) };
}
const appState = (projects: ProjectView[], jobs: Job[] = []): AppState => ({
  jobs,
  repos: [{ name: 'work-loop', path: 'C:/r/work-loop' }],
  reposError: null,
  upNext: { suggestion: null, askOthers: 0, readAt: null, reading: false, error: null, signIn: null, accountHold: null, product: null, repoPath: null },
  projects: projectsView(projects),
  banner: { runs: [], activity: {}, usage: null, destinations: [] },
  setup: [],
  jiraHold: null,
});
const renderLines = (projects: ProjectView[], jobs: Job[] = []): string =>
  renderToStaticMarkup(createElement(Projects, { state: { jobs, projects: projectsView(projects) }, openProject: () => {}, showOpenProject: () => {} }));
const renderBoard = (projects: ProjectView[], jobs: Job[] = [], storage = memory()): string =>
  renderToStaticMarkup(
    createElement(Board, { state: appState(projects, jobs), now: Date.parse(AT), open: () => {}, openProject: () => {}, reload: () => {}, storage: () => storage }),
  );
/** The markup of the one project line naming `name`. */
const lineOf = (html: string, name: string): string => {
  // Each <li> opens `<li class="project-line" draggable="true" …>`: take what follows that tag.
  const lines = html.split('<li class="project-line"').slice(1);
  const found = lines.find((l) => l.includes(`<strong>${name}</strong>`));
  expect(found, `a line for ${name}`).toBeDefined();
  return (found ?? '').slice(0, (found ?? '').indexOf('</li>'));
};
const PROJECTS_TSX = read('src', 'app', 'renderer', 'Projects.tsx');

describe("a project's line (check 1)", () => {
  it('names the project and its current phase with "n of m merged"', () => {
    const line = projectLineOf(ariadne(), []);
    expect(line.name).toBe('ARIADNE');
    expect(line.phase).toBe('Projects · 4 of 9 merged');
    const html = lineOf(renderLines([ariadne()]), 'ARIADNE');
    expect(html).toContain('>Projects · 4 of 9 merged<');
  });

  it('says No phase planned yet for a project with no phases', () => {
    expect(projectLineOf(empty('Tally'), []).phase).toBe('No phase planned yet');
    expect(lineOf(renderLines([empty('Tally')]), 'Tally')).toContain('>No phase planned yet<');
  });
});

describe("what's running (check 2)", () => {
  it('names the planned jobs running', () => {
    expect(projectLineOf(ariadne(), []).running).toEqual(['B3']);
    expect(lineOf(renderLines([ariadne()]), 'ARIADNE')).toContain('>running B3<');
  });

  it('with nothing running, says nothing about running, never an old id', () => {
    const quiet = ariadne();
    quiet.phases[1]!.jobs[2] = planned('B3', { state: 'merged', jobId: 'job-b3', jobStage: 'done' });
    expect(projectLineOf(quiet, []).running).toEqual([]);
    const html = lineOf(renderLines([quiet]), 'ARIADNE');
    expect(html).not.toContain('running');
    expect(html).not.toContain('B3');
  });
});

describe('what waits on Nick (check 3)', () => {
  const waiting = job('job-w', { project: { project: 'ARIADNE', plannedId: 'B3' }, stage: 'building', waiting: { kind: 'question', text: 'Which way?' } });
  const otherProject = job('job-o', { project: { project: 'Tally', plannedId: 'T1' }, stage: 'building', waiting: { kind: 'question', text: 'Which way?' } });
  const notWaiting = job('job-n', { project: { project: 'ARIADNE', plannedId: 'B4' }, stage: 'building', running: true });
  const gate = planning('job-p', 'ariadne');
  const unlinked = job('job-u', { stage: 'building', waiting: { kind: 'question', text: 'Which way?' } });

  it('counts the jobs linked to the project that wait, and its planning job at the phase gate, case ignored', () => {
    expect([waiting, otherProject, gate, unlinked].every(waitsOnYou)).toBe(true);
    expect(waitsOnYou(notWaiting)).toBe(false);
    expect(projectLineOf(ariadne(), [waiting, otherProject, notWaiting, gate, unlinked]).waiting).toBe(2);
    expect(projectLineOf(ariadne(), [otherProject, notWaiting, unlinked]).waiting).toBe(0);
    expect(isProjectJob('ARIADNE', gate)).toBe(true);
    expect(isProjectJob('ARIADNE', otherProject)).toBe(false);
    expect(lineOf(renderLines([ariadne()], [waiting, gate]), 'ARIADNE')).toContain('>2 waiting on you<');
    expect(lineOf(renderLines([ariadne()], []), 'ARIADNE')).not.toContain('waiting on you');
  });

  it("doesn't count a planning job for another project", () => {
    expect(projectLineOf(ariadne(), [planning('job-q', 'Tally')]).waiting).toBe(0);
  });
});

describe('the next offered job (check 4)', () => {
  it('is the first offered planned job in phase order, by id and short title, with Start and Skip', () => {
    const line = projectLineOf(ariadne(), []);
    expect(line.next).toEqual({ id: 'B1', title: shortTitle(B1_REQUEST), addRepo: false });
    const title = line.next!.title;
    expect(title.length).toBeLessThanOrEqual(TITLE_MAX);
    expect(title.endsWith('…')).toBe(true);
    expect(B1_REQUEST.startsWith(title.slice(0, -1))).toBe(true);
    const html = lineOf(renderLines([ariadne()]), 'ARIADNE');
    expect(html).toContain('>B1<');
    expect(html).toContain(`>${title}<`);
    expect(html).not.toContain(B1_REQUEST);
    expect(html).toContain('>Start</button>');
    expect(html).toContain('>Skip</button>');
  });

  it('takes an earlier phase first', () => {
    const p = ariadne();
    p.phases[0]!.jobs[2] = planned('A3', { state: 'offered' });
    expect(projectLineOf(p, []).next?.id).toBe('A3');
  });

  it('with nothing offered, shows no Start or Skip', () => {
    const p = ariadne();
    p.phases[1]!.jobs[0] = planned('B1', { state: 'running', jobId: 'job-b1', jobStage: 'building', request: B1_REQUEST });
    expect(projectLineOf(p, []).next).toBeNull();
    const html = lineOf(renderLines([p]), 'ARIADNE');
    expect(html).not.toContain('>Start</button>');
    expect(html).not.toContain('>Skip</button>');
    expect(html).not.toContain('Next:');
  });

  it('an offered Add a repo step shows "Add <repo>" with no Start: it opens the project screen', () => {
    const p = ariadne();
    p.phases[1]!.jobs[0] = planned('B0', { state: 'offered', kind: 'add-repo', repo: 'nuero', request: 'Add the nuero repo' });
    expect(projectLineOf(p, []).next).toEqual({ id: 'B0', title: 'Add nuero', addRepo: true });
    const html = lineOf(renderLines([p]), 'ARIADNE');
    expect(html).toContain('>Add nuero</button>');
    expect(html).not.toContain('>Start</button>');
  });
});

describe("the line's Start, Skip and switch (check 5)", () => {
  it('Start and Skip send projectStart(project, id, false) and projectSkip(project, id)', () => {
    expect(PROJECTS_TSX).toContain('onClick={() => void act(() => window.workLoop.projectStart(line.name, next.id, false))}');
    expect(PROJECTS_TSX).toContain('onClick={() => void act(() => window.workLoop.projectSkip(line.name, next.id))}');
  });

  it("the switch shows the project's keep going, and sends projectKeepGoing(project, checked)", () => {
    expect(PROJECTS_TSX).toContain('onChange={(e) => void act(() => window.workLoop.projectKeepGoing(line.name, e.target.checked))}');
    expect(lineOf(renderLines([ariadne()]), 'ARIADNE')).toMatch(/<input type="checkbox" checked=""\/>\s*Keep going/);
    expect(lineOf(renderLines([empty('Tally', false)]), 'Tally')).toMatch(/<input type="checkbox"\/>\s*Keep going/);
    expect(projectLineOf(ariadne(), []).keepGoing).toBe(true);
  });
});

describe('the line opens the project screen (check 6)', () => {
  it('its open button calls openProject with the name; Start, Skip and the switch are outside it', () => {
    expect(PROJECTS_TSX).toContain('className="project-open" title={`Open ${line.name}`} onClick={() => openProject(line.name)}');
    const html = lineOf(renderLines([ariadne()]), 'ARIADNE');
    const at = html.indexOf('class="project-open"');
    expect(at).toBeGreaterThan(-1);
    const openButton = html.slice(at, html.indexOf('</button>', at));
    expect(openButton).not.toContain('<button');
    expect(openButton).not.toContain('<input');
    expect(openButton).toContain('ARIADNE');
    expect(html.indexOf('>Start</button>')).toBeGreaterThan(at + openButton.length);
  });

  it('no button sits inside another anywhere in the line', () => {
    const html = renderLines([ariadne(), empty('Tally')]);
    let depth = 0;
    for (const m of html.matchAll(/<(\/?)button\b/g)) {
      depth += m[1] ? -1 : 1;
      expect(depth).toBeLessThanOrEqual(1);
    }
    expect(depth).toBe(0);
  });
});

describe('three lines, then "n more" (check 7)', () => {
  const four = [ariadne(), empty('Tally'), empty('Quest'), empty('Nova')];

  it('with four projects shows three lines and "1 more"; with three, no more', () => {
    expect(projectLinesOf(four, []).lines.map((l) => l.name)).toEqual(['ARIADNE', 'Tally', 'Quest']);
    expect(projectLinesOf(four, []).more).toBe(1);
    expect(moreLabel(1)).toBe('1 more');
    const html = renderLines(four);
    expect(html.split('<li class="project-line"').length - 1).toBe(3);
    expect(html).toContain('>1 more</button>');
    expect(html).not.toContain('<strong>Nova</strong>');
    expect(projectLinesOf(four.slice(0, 3), []).more).toBe(0);
    expect(renderLines(four.slice(0, 3))).not.toContain(' more</button>');
  });

  it('"1 more" puts the box on Open project, saved as a tab click is', () => {
    expect(PROJECTS_TSX).toContain('onClick={showOpenProject}');
    const board = read('src', 'app', 'renderer', 'Board.tsx');
    expect(board).toContain("showOpenProject={() => box.choose('open-project')}");
    expect(board).toContain('<StartBox state={state} reload={reload} openProject={openProject} box={box} storage={storage} onReorder={() => setLinesTick((t) => t + 1)} />');
    // box.choose is the tab's choose: it sets the mode and saves it.
    expect(board).toMatch(/const choose = \(m: BoxMode\): void => \{\s*setMode\(m\);\s*saveMode\(storage, m\);/);
    // And the box shows the mode Board holds: saved as Open project, its tab is selected.
    const storage = memory();
    storage.items.set(BOX_MODE_KEY, 'open-project');
    expect(/aria-selected="true"[^>]*>([^<]+)<\/button>/.exec(renderBoard([ariadne()], [], storage))?.[1]).toBe('Open project');
  });
});

describe('the main screen (check 8)', () => {
  const projects = [big('Alpha'), big('Beta')];
  const gate = planning('job-p', 'Alpha');
  const html = renderBoard(projects, [gate]);

  it("shows none of the planned jobs' requests but the next offer's short title, and no phase lists", () => {
    for (const p of projects) {
      for (const [i, j] of p.phases[0]!.jobs.entries()) {
        expect(html, j.id).not.toContain(j.request);
        if (i !== 2) expect(html, j.id).not.toContain(shortTitle(j.request));
      }
      expect(html).toContain(`>${shortTitle(bigRequest(p.name, 2))}<`);
    }
    expect(html).not.toContain('class="planned"');
    expect(html).not.toContain('class="phase"');
    expect(html).not.toContain('Start anyway');
  });

  it('puts the project lines first, then Waiting on you, then the columns', () => {
    const lines = html.indexOf('class="project-lines"');
    const waiting = html.indexOf('id="waiting-h"');
    const board = html.indexOf('aria-label="Board"');
    expect(html.indexOf('aria-label="Start"')).toBeLessThan(lines);
    expect(lines).toBeGreaterThan(-1);
    expect(waiting).toBeGreaterThan(lines);
    expect(board).toBeGreaterThan(waiting);
  });
});

describe('planned jobs on the project screen (check 9)', () => {
  const screen = (project: ProjectView): string =>
    renderToStaticMarkup(createElement(ProjectScreen, { project, jobs: [], open: () => {}, back: () => {} }));

  it('plannedTitle: a long request is cut, a short one is itself, an Add a repo step is "Add <repo>"', () => {
    const long = plannedTitle({ request: B1_REQUEST, repo: 'work-loop', kind: 'job' });
    expect(long.length).toBeLessThanOrEqual(TITLE_MAX);
    expect(long).toBe(shortTitle(B1_REQUEST));
    expect(long.endsWith('…')).toBe(true);
    expect(plannedTitle({ request: 'Do B2', repo: 'work-loop', kind: 'job' })).toBe('Do B2');
    expect(plannedTitle({ request: 'Clone it', repo: 'nuero', kind: 'add-repo' })).toBe('Add nuero');
  });

  it('shows every phase and planned job by its short title, the whole request only behind a click', () => {
    const p = big('Alpha');
    const html = screen(p);
    for (const j of p.phases[0]!.jobs) {
      const title = plannedLine(j);
      expect(html, j.id).toContain(`<summary class="planned-title">${title}</summary>`);
      // The whole request is there only inside its <details>, under the summary.
      const at = html.indexOf(j.request);
      expect(at, j.id).toBeGreaterThan(-1);
      expect(html.lastIndexOf('<details', at)).toBeGreaterThan(html.lastIndexOf('</details>', at));
    }
    expect(html).toContain('<strong>Only</strong>');
  });

  it('shows a request already short enough as plain text, with nothing to open', () => {
    const html = screen(ariadne());
    expect(html).toContain('<span class="planned-title">Do B2</span>');
    expect(html).not.toContain('<summary class="planned-title">Do B2</summary>');
    // The summary is the request's whole first line, not the 59-character title: the window cuts it to the width it has.
    expect(html).toContain(`<summary class="planned-title">${B1_REQUEST}</summary>`);
  });

  it('plannedLine: the first line of the request, whitespace collapsed and never cut; an Add a repo step is "Add <repo>"', () => {
    const long = 'Nick, 16 Dec 2026: from NEURO, for a task that already has a card, add it to ARIADNE as a job with its brief';
    expect(long.length).toBeGreaterThan(TITLE_MAX);
    expect(plannedLine({ request: long, repo: 'neuro', kind: 'job' })).toBe(long);
    expect(plannedLine({ request: `\n  First   line\there\nSecond line`, repo: 'neuro', kind: 'job' })).toBe('First line here');
    expect(plannedLine({ request: 'Clone it', repo: 'nuero', kind: 'add-repo' })).toBe('Add nuero');
  });

  it('lets a closed row\'s summary run the whole width left of the buttons: no wrapping until the request is opened', () => {
    const css = read('src', 'app', 'renderer', 'styles.css');
    const rule = (selector: string): string => {
      const at = css.indexOf(`\n${selector} {`);
      expect(at, selector).toBeGreaterThan(-1);
      return css.slice(at, css.indexOf('}', at));
    };
    expect(rule('.planned-text')).toContain('min-width: 0');
    expect(rule('.planned-text:not(:has(details[open]))')).toContain('flex-wrap: nowrap');
    expect(rule('.planned-text > details')).toContain('flex: 0 1 auto');
  });

  it('draws each planned job as its own row, divided from the next, its id and status at the top and its title on one line', () => {
    const p = big('Alpha');
    const html = screen(p);
    const rows = html.split('<li class="planned-job ').slice(1);
    expect(rows).toHaveLength(p.phases[0]!.jobs.length);
    for (const [i, row] of rows.entries()) {
      const j = p.phases[0]!.jobs[i]!;
      // One job per row: its id first, then its title, and no other job's id or title.
      expect(row.indexOf(`<span class="planned-id">${j.id}</span>`), j.id).toBeGreaterThan(-1);
      expect(row.indexOf(`<span class="planned-id">${j.id}</span>`)).toBeLessThan(row.indexOf(plannedLine(j)));
      for (const other of p.phases[0]!.jobs.filter((o) => o.id !== j.id)) expect(row).not.toContain(`>${other.id}<`);
    }
    const css = read('src', 'app', 'renderer', 'styles.css');
    const rule = (selector: string): string => {
      const at = css.indexOf(`\n${selector} {`);
      expect(at, selector).toBeGreaterThan(-1);
      return css.slice(at, css.indexOf('}', at));
    };
    expect(rule('.planned-job + .planned-job')).toContain('border-top: 1px solid var(--line)');
    expect(rule('.planned-job')).toContain('align-items: flex-start');
    expect(rule('.planned-job')).toMatch(/padding: \d+px/);
    expect(rule('.planned-title')).toContain('white-space: nowrap');
    expect(rule('.planned-title')).toContain('text-overflow: ellipsis');
  });

  it('keeps Start, Skip, Start anyway and the job links', () => {
    const html = screen(ariadne());
    for (const label of ['Start', 'Skip', 'Start anyway', 'Building', 'merged']) expect(html).toContain(`>${label}</button>`);
    expect(html).toContain('<strong>Engine</strong>');
    expect(html).toContain('<strong>Projects</strong>');
  });
});

describe('the Plans screen (checks 12 to 14)', () => {
  const plans = (projects: ProjectsView): string => renderToStaticMarkup(createElement(Plans, { projects, open: () => {}, openProject: () => {} }));
  /** Each group's markup, up to the next group. */
  const groups = (html: string): string[] => html.split('<details class="plan-group"').slice(1);

  it('opens from a Plans button in the header, beside What’s happening', () => {
    const main = read('src', 'app', 'renderer', 'main.tsx');
    expect(main).toMatch(/What's happening\s*<\/button>\s*<button type="button" className="nav"[^>]*onClick=\{\(\) => show\('plans'\)\}>\s*Plans\s*<\/button>/);
    expect(main).toMatch(/view === 'plans' \? \(\s*<Plans projects=\{state\.projects\} open=\{setJobId\} openProject=\{openProject\}[^>]*\/>/);
  });

  it('has a group per project, in order, each headed by its name and phase line', () => {
    const html = plans(projectsView([ariadne(), empty('Tally')]));
    const all = groups(html);
    expect(all).toHaveLength(2);
    const summaryOf = (g: string): string => g.slice(g.indexOf('<summary>'), g.indexOf('</summary>'));
    expect(summaryOf(all[0]!)).toContain('<strong>ARIADNE</strong>');
    expect(summaryOf(all[0]!)).toContain('>Phase 2 · 4 of 9 merged<');
    expect(summaryOf(all[1]!)).toContain('<strong>Tally</strong>');
    expect(summaryOf(all[1]!)).toContain('>No phase planned yet<');
  });

  it("starts with every group closed; inside, the plan with its actions and a way to the project's screen", () => {
    const html = plans(projectsView([ariadne(), big('Alpha')]));
    const tags = [...html.matchAll(/<details class="plan-group"[^>]*>/g)].map((m) => m[0]);
    expect(tags).toHaveLength(2);
    for (const tag of tags) expect(tag).not.toMatch(/\bopen\b/);
    const [first] = groups(html);
    const inside = first!.slice(first!.indexOf('</summary>'));
    for (const label of ['Start', 'Skip', 'Start anyway', 'Building']) expect(inside).toContain(`>${label}</button>`);
    expect(inside).toContain(`>${B1_REQUEST}</summary>`);
    expect(first!.slice(0, first!.indexOf('</summary>'))).toContain('>Open project screen</button>');
    expect(read('src', 'app', 'renderer', 'Plans.tsx')).toMatch(/e\.preventDefault\(\);\s*openProject\(p\.name\);/);
  });

  it('with no projects says so and points to New project; lists files that do not load', () => {
    const html = plans(projectsView([], [{ file: 'broken.json', reason: "doesn't parse" }]));
    expect(html).toContain('No projects yet: start one from New project.');
    expect(html).toContain('broken.json: doesn&#x27;t parse');
  });
});

describe('MoSCoW on the project screen and the main row', () => {
  const screen = (project: ProjectView): string =>
    renderToStaticMarkup(createElement(ProjectScreen, { project, jobs: [], open: () => {}, back: () => {} }));
  /**
   * One phase "Bands": S1 Should, C1 Could, M1 Must (running), W1 and W2 Won't (offered), M2 Must (offered), listed so.
   * A second phase "Later" has only a Should.
   */
  const rated = (): ProjectView => ({
    name: 'Rated',
    goal: 'Prove bands',
    file: 'rated.json',
    keepGoing: false,
    phases: [
      {
        name: 'Bands',
        progress: { name: 'Bands', planned: 3, running: 1, merged: 0, wont: 2 },
        jobs: [
          planned('S1', { moscow: 'should' }),
          planned('C1', { moscow: 'could' }),
          planned('M1', { moscow: 'must', state: 'running', jobId: 'job-m1', jobStage: 'building', movable: false }),
          planned('W1', { moscow: 'wont' }),
          planned('W2', { moscow: 'wont' }),
          planned('M2', { moscow: 'must' }),
        ],
      },
      { name: 'Later', progress: { name: 'Later', planned: 1, running: 0, merged: 0, wont: 0 }, jobs: [planned('L1')] },
    ],
  });
  /** The markup of one phase, from its heading to the next phase's. */
  const phaseOf = (html: string, name: string): string => {
    const at = html.indexOf(`<strong>${name}</strong>`);
    const next = html.indexOf('<div class="phase">', at);
    return html.slice(at, next === -1 ? undefined : next);
  };
  const rowOf = (html: string, id: string): string => {
    const at = html.indexOf(`<span class="planned-id">${id}</span>`);
    return html.slice(html.lastIndexOf('<li', at), html.indexOf('</li>', at));
  };

  it("groups each phase's jobs by band, Must first, each band headed with its count (check 11)", () => {
    const html = phaseOf(screen(rated()), 'Bands');
    const heads = [...html.matchAll(/class="band-head[^"]*"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(heads).toEqual(['Must · 2', 'Should · 1', 'Could · 1', 'Won&#x27;t · 2']);
    const ids = [...html.matchAll(/<span class="planned-id">([^<]+)<\/span>/g)].map((m) => m[1]);
    expect(ids).toEqual(['M1', 'M2', 'S1', 'C1', 'W1', 'W2']);
  });

  it('shows each row its rating as a coloured tag, a button on a movable row and plain on a running one (check 11)', () => {
    const html = screen(rated());
    for (const [id, m, label] of [['S1', 'should', 'Should'], ['C1', 'could', 'Could'], ['M2', 'must', 'Must'], ['W1', 'wont', 'Won&#x27;t']] as const) {
      expect(rowOf(html, id), id).toMatch(new RegExp(`<button type="button" class="moscow-tag ${m}"[^>]*>${label}</button>`));
    }
    expect(rowOf(html, 'M1')).toContain('<span class="moscow-tag must">Must</span>');
    expect(rowOf(html, 'M1')).not.toContain('class="step-button"');
    expect(rowOf(html, 'M1')).toContain('draggable="false"');
    expect(rowOf(html, 'S1')).toContain('draggable="true"');
    const css = read('src', 'app', 'renderer', 'styles.css');
    for (const m of ['must', 'should', 'could', 'wont']) expect(css).toContain(`.moscow-tag.${m} {`);
  });

  it("puts the Won't band last, closed, its rows greyed with Start and no offered badge or Skip (checks 5, 11)", () => {
    const html = phaseOf(screen(rated()), 'Bands');
    const tag = /<details class="band band-wont"[^>]*>/.exec(html)?.[0] ?? '';
    expect(tag).not.toBe('');
    expect(tag).not.toMatch(/\bopen\b/);
    const band = html.slice(html.indexOf(tag));
    expect(band).toMatch(/^<details class="band band-wont"><summary class="band-head"[^>]*>Won&#x27;t · 2<\/summary>/);
    for (const id of ['W1', 'W2']) {
      const row = rowOf(html, id);
      expect(band, id).toContain(`<span class="planned-id">${id}</span>`);
      expect(row).toMatch(/^<li class="planned-job offered wont"/);
      expect(row).toContain('>Start</button>');
      expect(row).not.toContain('>Skip</button>');
      expect(row).not.toContain('>offered<');
    }
    expect(rowOf(html, 'M2')).toContain('>Skip</button>');
    expect(read('src', 'app', 'renderer', 'styles.css')).toMatch(/\.planned-job\.wont \{ opacity: [0-9.]+; \}/);
    // A phase with no Won'ts has no Won't band (until a drag is under way).
    expect(phaseOf(screen(rated()), 'Later')).not.toContain('band-wont');
  });

  it("the phase line counts Won'ts apart (check 6)", () => {
    const html = screen(rated());
    expect(html).toContain("3 planned · 1 running · 0 merged · 2 won&#x27;t");
    expect(html).toContain('Phase 1 · 0 of 6 merged, 2 won&#x27;t');
  });

  it("the main row's next job follows the working order and is never a Won't (check 5)", () => {
    // M1 is running, so M2 (Must, listed last) comes before S1 (Should, listed first).
    expect(projectLineOf(rated(), []).next?.id).toBe('M2');
    const onlyWont = rated();
    onlyWont.phases = [{ ...onlyWont.phases[0]!, jobs: onlyWont.phases[0]!.jobs.filter((j) => j.moscow === 'wont') }];
    expect(projectLineOf(onlyWont, []).next).toBeNull();
    expect(projectLineOf(rated(), []).phase).toBe('Bands · 0 of 6 merged, 2 won\'t');
  });

  it('has ▲ / ▼ on each movable row, off at the very top and bottom, sending the same move as a drag (check 10)', () => {
    const html = screen(rated());
    const tagOf = (h: string, id: string, dir: string): string => new RegExp(`<button(?:(?!<button)[^>])*aria-label="Move ${id} ${dir}"[^>]*>`).exec(h)?.[0] ?? '';
    expect(tagOf(html, 'M2', 'up')).not.toBe('');
    expect(tagOf(html, 'M2', 'down')).not.toBe('');
    // M1 (running) is above M2, so M2 can still go up; a running row has no buttons at all.
    expect(tagOf(html, 'M2', 'up')).not.toContain('disabled');
    expect(tagOf(html, 'M1', 'up')).toBe('');
    // The very top (a Must first in the first phase) and the very bottom (a Could last in the last phase): off.
    const ends = screen({ ...rated(), phases: [{ name: 'Only', progress: rated().phases[1]!.progress, jobs: [planned('T', { moscow: 'must' }), planned('U', { moscow: 'could' })] }] });
    expect(tagOf(ends, 'T', 'up')).toContain('disabled=""');
    expect(tagOf(ends, 'T', 'down')).not.toContain('disabled');
    expect(tagOf(ends, 'U', 'down')).toContain('disabled=""');
    expect(tagOf(ends, 'U', 'up')).not.toContain('disabled');
    // Each sends a step, which the main process turns into the drop it means (stepTarget) and checks with moveOf, as a
    // drag; with done rows hidden, the drop worked out on the rows shown (stepMove, below).
    expect(PROJECTS_TSX).toContain('const move = stepMove(shown, j.id, dir, hidden);');
    expect(PROJECTS_TSX).toContain('if (move !== null) void send(j.id, move);');
    expect(PROJECTS_TSX).toContain('disabled={disabled || stepTarget(plan, job.id, dir) === null}');
    expect(PROJECTS_TSX).toContain('plan={shown}');
    expect(PROJECTS_TSX).toContain('void send(id, { to: { phase, moscow, before } })');
    expect(PROJECTS_TSX).toContain('choose={canMove ? (m) => void send(j.id, { rate: m }) : null}');
    expect(PROJECTS_TSX).toContain('await window.workLoop.projectMove(project.name, id, move, confirmed)');
    expect(read('src', 'app', 'main.ts')).toMatch(/CHANNELS\.projectMove[\s\S]{0,300}parseMove\(move\)[\s\S]{0,200}projects\.move\(/);
  });

  it("drags with plain HTML5 events: movable rows draggable, every row and band heading a drop target", () => {
    expect(PROJECTS_TSX).toContain('draggable={canMove}');
    expect(PROJECTS_TSX).toContain("e.dataTransfer.setData('text/plain', j.id)");
    expect(PROJECTS_TSX).toMatch(/onDrop: \(e: DragEvent\) => \{/);
    expect(PROJECTS_TSX).toContain('const { dropKey, ...head } = dropOn(phase.name, band, null);');
    expect(PROJECTS_TSX).toContain('const { dropKey: rowKey, ...drop } = dropOn(phase.name, band, j.id);');
  });

  it("shows a refusal in red on its row, and a question with Yes (the same move, confirmed) and No (check 11)", () => {
    const refused = renderToStaticMarkup(createElement(RowSaid, { said: { id: 'D9', text: 'D9 needs D2 first', ask: null }, yes: () => {}, no: () => {} }));
    expect(refused).toBe('<span class="error small row-said">D9 needs D2 first</span>');
    const ask = renderToStaticMarkup(
      createElement(RowSaid, { said: { id: 'D10', text: "D11 (Must) depends on D10. Make D10 Won't anyway?", ask: { rate: 'wont' } }, yes: () => {}, no: () => {} }),
    );
    expect(ask).toContain('D11 (Must) depends on D10. Make D10 Won&#x27;t anyway?');
    expect(ask).toContain('>Yes</button>');
    expect(ask).toContain('>No</button>');
    // It sits in the job's own row, and Yes sends the move again with confirmed.
    expect(PROJECTS_TSX).toMatch(/\{said\?\.id === j\.id && \(\s*<RowSaid/);
    expect(PROJECTS_TSX).toContain('yes={(move) => void send(j.id, move, true)}');
  });
});

describe('Hide done on the plan', () => {
  /**
   * Phase "Built": A1 (Must) and A2 (Should, done elsewhere), both merged. Phase "Now", listed so: M1 Must merged, M2
   * Must offered, M3 Must waiting, S1 Should running, S2 Should planned, S3 Should ended, C1 Could merged, X1 Could an
   * Add a repo step whose repo is added.
   */
  const mixed = (): ProjectView => ({
    name: 'Mixed',
    goal: 'Prove Hide done',
    file: 'mixed.json',
    keepGoing: false,
    phases: [
      {
        name: 'Built',
        progress: { name: 'Built', planned: 0, running: 0, merged: 2, wont: 0 },
        jobs: [
          planned('A1', { moscow: 'must', state: 'merged', jobId: 'job-a1', jobStage: 'done', movable: false }),
          planned('A2', { moscow: 'should', state: 'merged', done: 'shipped by hand', movable: false }),
        ],
      },
      {
        name: 'Now',
        progress: { name: 'Now', planned: 4, running: 1, merged: 3, wont: 0 },
        jobs: [
          planned('M1', { moscow: 'must', state: 'merged', jobId: 'job-m1', jobStage: 'done', movable: false }),
          planned('M2', { moscow: 'must', state: 'offered' }),
          planned('M3', { moscow: 'must', state: 'waiting', dependsOn: ['M2'], waitsOn: ['M2'] }),
          planned('S1', { moscow: 'should', state: 'running', jobId: 'job-s1', jobStage: 'building', movable: false }),
          planned('S2', { moscow: 'should', state: 'planned', skipped: true }),
          planned('S3', { moscow: 'should', state: 'ended', jobId: 'job-s3', jobStage: 'done', endedReason: 'Cancelled' }),
          planned('C1', { moscow: 'could', state: 'merged', jobId: 'job-c1', jobStage: 'done', movable: false }),
          planned('X1', { moscow: 'could', state: 'merged', kind: 'add-repo', repo: 'nuero', cloneUrl: 'https://github.com/o/nuero.git', movable: false }),
        ],
      },
    ],
  });
  const MERGED = ['A1', 'A2', 'M1', 'C1', 'X1'];
  const NOT_DONE = ['M2', 'M3', 'S1', 'S2', 'S3'];
  const storing = (value: string | null): ModeStorage & { items: Map<string, string> } => {
    const s = memory();
    if (value !== null) s.items.set(HIDE_DONE_KEY, value);
    return s;
  };
  const draw = (project: ProjectView, storage: () => ModeStorage | null = () => storing(null)): string =>
    renderToStaticMarkup(createElement(ProjectPhases, { project, open: () => {}, storage }));
  const ids = (html: string): string[] => [...html.matchAll(/<span class="planned-id">([^<]+)<\/span>/g)].map((m) => m[1] ?? '');
  const buttonOf = (html: string): string => /<button[^>]*class="link hide-done"[^>]*>[^<]*<\/button>/.exec(html)?.[0] ?? '';
  const phaseOf = (html: string, name: string): string => {
    const at = html.indexOf(`<strong>${name}</strong>`);
    const next = html.indexOf('<div class="phase">', at);
    return html.slice(at, next === -1 ? undefined : next);
  };
  const heads = (html: string): string[] => [...html.matchAll(/class="band-head[^"]*"[^>]*>([^<]+)</g)].map((m) => m[1] ?? '');
  const stepTag = (html: string, id: string, dir: string): string =>
    new RegExp(`<button(?:(?!<button)[^>])*aria-label="Move ${id} ${dir}"[^>]*>`).exec(html)?.[0] ?? '';

  it('hideDone leaves out the merged jobs only, ended ones staying, and doneCount counts them (check 1)', () => {
    const view = mixed();
    const hidden = hideDone(view);
    const left = hidden.phases.flatMap((p) => p.jobs.map((j) => j.id));
    expect(left).toEqual(NOT_DONE);
    expect(doneCount(view)).toBe(MERGED.length);
    expect(doneCount(hidden)).toBe(0);
    // The view it was given is left as it was.
    expect(view.phases.flatMap((p) => p.jobs).map((j) => j.id)).toEqual(['A1', 'A2', 'M1', 'M2', 'M3', 'S1', 'S2', 'S3', 'C1', 'X1']);
  });

  it('shows Hide done while the done jobs are drawn, and once hidden draws none of them and every other row (check 1)', () => {
    const shown = draw(mixed());
    expect(buttonOf(shown)).toContain('>Hide done</button>');
    expect(ids(shown)).toEqual(['A1', 'A2', 'M1', 'M2', 'M3', 'S1', 'S2', 'S3', 'C1', 'X1']);
    const hidden = draw(mixed(), () => storing('1'));
    for (const id of MERGED) expect(ids(hidden), id).not.toContain(id);
    expect(ids(hidden)).toEqual(NOT_DONE);
    // The button sits at the top of the plan, before the first phase.
    expect(hidden.indexOf('hide-done')).toBeLessThan(hidden.indexOf('<div class="phase">'));
  });

  it('reads "Show done (n)" once hidden, n the merged jobs in the project, and toggles through saveHideDone (check 2)', () => {
    expect(hideDoneLabel(true, 4)).toBe('Show done (4)');
    expect(hideDoneLabel(false, 4)).toBe('Hide done');
    expect(buttonOf(draw(mixed(), () => storing('1')))).toContain('>Show done (5)</button>');
    expect(buttonOf(draw(mixed(), () => storing('1')))).toContain('aria-pressed="true"');
    expect(buttonOf(draw(mixed()))).toContain('aria-pressed="false"');
    // A click flips it and saves the new choice; Show done draws them again (the shown markup above).
    expect(PROJECTS_TSX).toMatch(/className="link hide-done"[\s\S]{0,120}onClick=\{\(\) => \{\s*saveHideDone\(storage, !hidden\);\s*setHidden\(!hidden\);\s*\}\}/);
    expect(PROJECTS_TSX).toContain('const shown = hidden ? hideDone(project) : project;');
  });

  it('has no button on a project with nothing merged, and draws its plan exactly as before (check 3)', () => {
    const none = ariadne();
    none.phases = [{ ...none.phases[1]!, jobs: none.phases[1]!.jobs.filter((j) => j.state !== 'merged') }];
    expect(doneCount(none)).toBe(0);
    const plain = draw(none);
    expect(plain).not.toContain('hide-done');
    expect(draw(none, () => storing('1'))).toBe(plain);
    expect(ids(plain)).toEqual(['B1', 'B2', 'B3']);
  });

  it("keeps each phase's heading and progress line, the merged count with the hidden ones in it (check 4)", () => {
    const view = mixed();
    const hidden = hideDone(view);
    expect(hidden.phases.map((p) => p.name)).toEqual(['Built', 'Now']);
    expect(hidden.phases.map((p) => p.progress)).toEqual(view.phases.map((p) => p.progress));
    const html = draw(mixed(), () => storing('1'));
    // Built is all merged: its heading and progress line are still drawn, with no rows.
    expect(phaseOf(html, 'Built')).toContain('0 planned · 0 running · 2 merged');
    expect(phaseOf(html, 'Built')).not.toContain('planned-job');
    expect(phaseOf(html, 'Now')).toContain('4 planned · 1 running · 3 merged');
  });

  it('counts only the rows shown in a band heading, and drops a band of only merged rows (check 5)', () => {
    expect(heads(phaseOf(draw(mixed()), 'Now'))).toEqual(['Must · 3', 'Should · 3', 'Could · 2']);
    expect(heads(phaseOf(draw(mixed(), () => storing('1')), 'Now'))).toEqual(['Must · 2', 'Should · 3']);
    expect(heads(phaseOf(draw(mixed(), () => storing('1')), 'Built'))).toEqual([]);
    // Bands are drawn from the plan as shown, so a band hidden empty still opens while a job is being dragged.
    expect(PROJECTS_TSX).toContain('{shown.phases.map((phase) => (');
    expect(PROJECTS_TSX).toContain('if (rows.length === 0 && dragging === null) return null;');
  });

  it('steps ▲ / ▼ over hidden rows, past a shown one, and is off with no shown row left to pass (check 6)', () => {
    // M0 Must offered, M1 Must merged, M2 Must offered: up from M2 passes M1 shown, M0 hidden.
    const one = (jobs: PlannedView[]): ProjectView => ({ ...mixed(), phases: [{ name: 'Only', progress: { name: 'Only', planned: 2, running: 0, merged: 1, wont: 0 }, jobs }] });
    const m1 = planned('M1', { moscow: 'must', state: 'merged', movable: false });
    const view = one([planned('M0', { moscow: 'must' }), m1, planned('M2', { moscow: 'must' })]);
    expect(stepTarget(view, 'M2', 'up')).toEqual({ phase: 'Only', moscow: 'must', before: 'M1' });
    expect(stepTarget(hideDone(view), 'M2', 'up')).toEqual({ phase: 'Only', moscow: 'must', before: 'M0' });
    // Hidden, the window sends that drop itself (the main process works a step out on the file, beside M1).
    expect(stepMove(hideDone(view), 'M2', 'up', true)).toEqual({ to: { phase: 'Only', moscow: 'must', before: 'M0' } });
    expect(stepMove(view, 'M2', 'up', false)).toEqual({ step: 'up' });
    // Only a merged row above: shown, ▲ is on (it would go before M1); hidden, nothing shown is left to pass, so off.
    const top = one([m1, planned('M2', { moscow: 'must' })]);
    expect(stepTarget(top, 'M2', 'up')).not.toBeNull();
    expect(stepMove(hideDone(top), 'M2', 'up', true)).toBeNull();
    expect(stepTag(draw(top), 'M2', 'up')).not.toContain('disabled');
    expect(stepTag(draw(top, () => storing('1')), 'M2', 'up')).toContain('disabled=""');
    expect(stepTag(draw(top, () => storing('1')), 'M2', 'down')).not.toContain('disabled');
  });

  it('remembers the choice in storage, and with storage missing or throwing starts shown and still works (check 7)', () => {
    const s = storing(null);
    expect(loadHideDone(() => s)).toBe(false);
    saveHideDone(() => s, true);
    expect(s.items.get(HIDE_DONE_KEY)).toBe('1');
    expect(loadHideDone(() => s)).toBe(true);
    // Drawn again with the same storage, the plan starts hidden.
    expect(ids(draw(mixed(), () => s))).toEqual(NOT_DONE);
    saveHideDone(() => s, false);
    expect(loadHideDone(() => s)).toBe(false);
    expect(ids(draw(mixed(), () => s))).toContain('M1');

    expect(loadHideDone(() => storing('yes'))).toBe(false);
    expect(loadHideDone(() => null)).toBe(false);
    const throwsOnRead: ModeStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    const noStorage = (): ModeStorage => {
      throw new Error('no storage');
    };
    expect(loadHideDone(() => throwsOnRead)).toBe(false);
    expect(loadHideDone(noStorage)).toBe(false);
    expect(() => saveHideDone(() => throwsOnRead, true)).not.toThrow();
    expect(() => saveHideDone(noStorage, true)).not.toThrow();
    for (const storage of [() => throwsOnRead, noStorage]) {
      const html = draw(mixed(), storage);
      expect(buttonOf(html)).toContain('>Hide done</button>');
      expect(ids(html)).toContain('M1');
    }
    // With no storage given, the window's own; outside a window (these tests, other hosts) that throws and is caught.
    expect(ids(renderToStaticMarkup(createElement(ProjectPhases, { project: mixed(), open: () => {} })))).toContain('M1');
  });
});

describe('dragging a project line to reorder (checks 5 to 7)', () => {
  const drawLines = (projects: ProjectView[], storage: ModeStorage): string =>
    renderToStaticMarkup(
      createElement(Projects, { state: { jobs: [], projects: projectsView(projects) }, openProject: () => {}, showOpenProject: () => {}, storage: () => storage }),
    );
  /** The project names on the main screen's lines, in the order drawn. */
  const lineNames = (html: string): string[] => [...html.matchAll(/<li class="project-line"[^>]*>[\s\S]*?<strong>([^<]+)<\/strong>/g)].map((m) => m[1] ?? '');
  /** The names in the box's Open project list, in the order drawn. */
  const rowNames = (html: string): string[] => [...html.matchAll(/class="project-row"[^>]*><strong>([^<]+)<\/strong>/g)].map((m) => m[1] ?? '');
  const stored = (names: string[]): ModeStorage => {
    const storage = memory();
    saveProjectOrder(() => storage, names);
    return storage;
  };
  const three = [ariadne(), empty('Tally'), empty('Quest')];
  const four = [...three, empty('Nova')];

  it('draws the lines in the saved order, each one draggable (check 5)', () => {
    const html = drawLines(three, stored(['Quest', 'ARIADNE']));
    expect(lineNames(html)).toEqual(['Quest', 'ARIADNE', 'Tally']);
    expect(html.match(/<li class="project-line" draggable="true"/g)).toHaveLength(3);
    // What a drop does: the dragged name goes before the target, is saved, and is there when drawn again.
    const storage = stored(['ARIADNE', 'Tally', 'Quest']);
    saveProjectOrder(() => storage, reorderNames(['ARIADNE', 'Tally', 'Quest'], 'Quest', 'ARIADNE'));
    expect(lineNames(drawLines(three, storage))).toEqual(['Quest', 'ARIADNE', 'Tally']);
    expect(PROJECTS_TSX).toMatch(/saveProjectOrder\(storage, names\);\s*setSaved\(names\);/);
  });

  it('shows the first three of the saved order, and Open project lists them all in that order (check 6)', () => {
    const storage = stored(['Nova', 'Quest']);
    const html = drawLines(four, storage);
    expect(lineNames(html)).toEqual(['Nova', 'Quest', 'ARIADNE']);
    expect(html).toContain('>1 more</button>');
    const open = renderToStaticMarkup(createElement(OpenProject, { projects: projectsView(four), open: () => {}, storage: () => storage }));
    expect(rowNames(open)).toEqual(['Nova', 'Quest', 'ARIADNE', 'Tally']);
  });

  it('keeps file order and every action with no saved order; a drop on its own line changes nothing (check 7)', () => {
    const html = drawLines([ariadne(), empty('Tally')], memory());
    expect(lineNames(html)).toEqual(['ARIADNE', 'Tally']);
    const line = lineOf(html, 'ARIADNE');
    expect(line).toContain('class="project-open"');
    expect(line).toContain('>Start</button>');
    expect(line).toContain('>Skip</button>');
    expect(line).toContain('Keep going');
    expect(reorderNames(['ARIADNE', 'Tally'], 'Tally', 'Tally')).toEqual(['ARIADNE', 'Tally']);
    // A drop on itself returns before anything is saved.
    expect(PROJECTS_TSX).toMatch(/if \(from === null \|\| from === target\) return;/);
  });
});
