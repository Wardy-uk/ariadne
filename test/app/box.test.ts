// The box's four modes: New job, New project, Open project and Add a repo, chosen by tabs and remembered; each mode's fields and
// what its submit sends; Open project's list and the project screen. Rendered with renderToStaticMarkup, as the
// PR line's test is: the components touch window.workLoop only in their handlers.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AppState, WorkLoopApi } from '../../src/app/api.js';
import {
  BOX_MODES,
  BOX_MODE_KEY,
  EMPTY_PROJECT,
  type ModeStorage,
  NEW_REPO,
  NO_REPOS_YET,
  PROJECT_ORDER_KEY,
  loadMode,
  loadProjectOrder,
  modeOf,
  openingMode,
  newProjectReady,
  orderProjects,
  planNextButton,
  planNextReady,
  projectRowOf,
  reorderNames,
  repoOptions,
  saveMode,
  saveProjectOrder,
  sendNewJob,
  sendNewProject,
  sendPlanNext,
} from '../../src/app/box.js';
import { INVESTIGATE, TRIAGE } from '../../src/app/board.js';
import { briefsDir } from '../../src/app/briefs.js';
import { AddRepo } from '../../src/app/renderer/AddRepo.js';
import { StartBox } from '../../src/app/renderer/Board.js';
import { NewProject } from '../../src/app/renderer/NewProject.js';
import { OpenProject } from '../../src/app/renderer/OpenProject.js';
import { PlanNextPhase, ProjectScreen } from '../../src/app/renderer/ProjectScreen.js';
import { UpNextColumn } from '../../src/app/renderer/UpNextColumn.js';
import { type Job, createJob } from '../../src/core/job.js';
import type { PlannedView, ProjectView } from '../../src/core/project.js';
import type { ProjectsView } from '../../src/runner/projects.js';
import type { UpNextView } from '../../src/runner/upnext.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8');
const AT = '2026-12-12T10:00:00.000Z';
const REPOS = [
  { name: 'work-loop', path: 'C:/r/work-loop' },
  { name: 'nuero', path: 'C:/r/nuero' },
];

/** A storage held in a Map, as localStorage would hold it. */
function memory(): ModeStorage & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return { items, getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) };
}
const throwing: ModeStorage = {
  getItem: () => {
    throw new Error('blocked');
  },
  setItem: () => {
    throw new Error('blocked');
  },
};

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

/** ARIADNE: phase 1 all merged (3 of 3), phase 2 with 4 of 9 merged, 1 running, 4 planned. */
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
          planned('B1', { state: 'offered' }),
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

const projectsView = (projects: ProjectView[], errors: ProjectsView['errors'] = []): ProjectsView => ({ projects, errors });
const boxState = (projects: ProjectView[] = [ariadne()]): Pick<AppState, 'repos' | 'reposError' | 'projects'> => ({
  repos: REPOS,
  reposError: null,
  projects: projectsView(projects),
});
const renderBox = (storage: () => ModeStorage | null, projects?: ProjectView[]): string =>
  renderToStaticMarkup(createElement(StartBox, { state: boxState(projects), reload: () => {}, openProject: () => {}, storage }));

/** The tab marked selected, by its label. */
const selectedTab = (html: string): string | null => /aria-selected="true"[^>]*>([^<]+)<\/button>/.exec(html)?.[1] ?? null;
/** The <button …>label</button> tag, with its attributes. */
const buttonTag = (html: string, label: string): string => {
  const at = html.indexOf(`>${label}</button>`);
  expect(at, `a ${label} button`).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf('<button', at), at);
};

/** A fake window API: records each call and answers null. */
function fakeApi() {
  const calls: [string, ...unknown[]][] = [];
  const said = (name: string) => vi.fn(async (...args: unknown[]) => (calls.push([name, ...args]), null));
  return {
    calls,
    api: {
      start: said('start'),
      startNewRepo: said('startNewRepo'),
      createProject: said('createProject'),
      planNextPhase: said('planNextPhase'),
    } as unknown as WorkLoopApi,
  };
}

describe('the modes and their memory (check 1)', () => {
  it('opens in New job with nothing saved, or a value that is not a mode', () => {
    expect(modeOf(null)).toBe('new-job');
    expect(modeOf(undefined)).toBe('new-job');
    expect(modeOf('')).toBe('new-job');
    expect(modeOf('plan-phase')).toBe('new-job');
    expect(modeOf('new-project')).toBe('new-project');
    expect(modeOf('open-project')).toBe('open-project');
    expect(selectedTab(renderBox(() => memory()))).toBe('New job');
    const junk = memory();
    junk.items.set(BOX_MODE_KEY, 'junk');
    expect(selectedTab(renderBox(() => junk))).toBe('New job');
  });

  it('shows the four tabs, in order, at the top of the box', () => {
    const html = renderBox(() => memory());
    expect(html).toContain('role="tablist"');
    const tabs = [...html.matchAll(/role="tab"[^>]*>([^<]+)<\/button>/g)].map((m) => m[1]);
    expect(tabs).toEqual(['New job', 'New project', 'Open project', 'Add a repo']);
    expect(html.indexOf('role="tablist"')).toBeLessThan(html.indexOf('role="tabpanel"'));
  });

  it('reopens in the mode chosen last: New project, or Open project', () => {
    const storage = memory();
    saveMode(() => storage, 'new-project');
    expect(loadMode(() => storage)).toBe('new-project');
    expect(selectedTab(renderBox(() => storage))).toBe('New project');
    saveMode(() => storage, 'open-project');
    expect(selectedTab(renderBox(() => storage))).toBe('Open project');
    saveMode(() => storage, 'new-job');
    expect(selectedTab(renderBox(() => storage))).toBe('New job');
  });

  it('saves the mode whenever a tab is chosen', () => {
    const board = read('src', 'app', 'renderer', 'Board.tsx');
    expect(board).toMatch(/const choose = \(m: BoxMode\): void => \{\s*setMode\(m\);\s*saveMode\(storage, m\);/);
    expect(board).toContain('onClick={() => choose(m)}');
    expect(board).toMatch(/useState<BoxMode>\(\(\) => \{\s*const saved = loadMode\(storage\);\s*return repos \? openingMode\(saved, repos\.repos\.length, repos\.reposError\) : saved;/);
    expect(board).toContain('const windowStorage = (): ModeStorage => window.localStorage;');
  });

  describe('a new engineer, with no repos yet (R1: the repo list starts empty, Add a repo front and centre)', () => {
    const noRepos = (reposError: string | null = null) =>
      renderToStaticMarkup(
        createElement(StartBox, { state: { ...boxState(), repos: [], reposError }, reload: () => {}, openProject: () => {}, storage: () => memory() }),
      );

    it('opens the box on Add a repo, whatever tab was saved, since nothing else can start', () => {
      for (const saved of BOX_MODES) expect(openingMode(saved, 0)).toBe('add-repo');
      expect(selectedTab(noRepos())).toBe('Add a repo');
      const storage = memory();
      saveMode(() => storage, 'new-project');
      expect(selectedTab(renderToStaticMarkup(createElement(StartBox, { state: { ...boxState(), repos: [] }, reload: () => {}, openProject: () => {}, storage: () => storage })))).toBe(
        'Add a repo',
      );
      // Opening on it is not choosing it: the saved tab is left for once a repo is there.
      expect(loadMode(() => storage)).toBe('new-project');
    });

    it('opens on the saved tab once there is a repo, and while repos.json fails to read (an error, not an empty list)', () => {
      expect(openingMode('new-project', 1)).toBe('new-project');
      expect(openingMode('new-job', 0, 'repos.json: Unexpected token')).toBe('new-job');
      expect(selectedTab(noRepos('repos.json: Unexpected token'))).toBe('New job');
    });

    it('a job started with no repos says to add one on the Add a repo tab, not to edit repos.json', () => {
      expect(NO_REPOS_YET).toBe('No repos yet: add one on the Add a repo tab.');
      expect(NO_REPOS_YET).not.toMatch(/repos\.json/);
      expect(read('src', 'app', 'request.ts')).toContain('export { NO_REPOS_YET }');
      expect(read('src', 'app', 'renderer', 'UpNextColumn.tsx')).toContain('{NO_REPOS_YET}');
    });
  });

  it("a storage that throws, or isn't there, doesn't break the box: it opens in New job", () => {
    expect(() => saveMode(() => throwing, 'open-project')).not.toThrow();
    expect(loadMode(() => throwing)).toBe('new-job');
    const gone = (): ModeStorage => {
      throw new ReferenceError('localStorage is not defined');
    };
    expect(() => saveMode(gone, 'new-project')).not.toThrow();
    expect(loadMode(gone)).toBe('new-job');
    expect(loadMode(() => null)).toBe('new-job');
    expect(selectedTab(renderBox(() => throwing))).toBe('New job');
    expect(selectedTab(renderBox(gone))).toBe('New job');
  });
});

describe('New job (checks 2 and 3)', () => {
  const html = renderBox(() => memory());

  it("the Repo list is Named in the request, each repo, Not sure: investigate first, Triage this ticket and New repo…, with no Plan a phase…", () => {
    expect(repoOptions(REPOS)).toEqual([
      { value: '', label: 'Named in the request' },
      { value: 'C:/r/work-loop', label: 'work-loop' },
      { value: 'C:/r/nuero', label: 'nuero' },
      { value: INVESTIGATE, label: 'Not sure: investigate first' },
      { value: TRIAGE, label: 'Triage this ticket (ND or NT key)' },
      { value: NEW_REPO, label: 'New repo…' },
    ]);
    // The value Up next's card sends, and never a repo's path (those have a slash).
    expect(INVESTIGATE).not.toContain('/');
    const select = html.slice(html.indexOf('<select id="start-repo"'), html.indexOf('</select>'));
    const options = [...select.matchAll(/<option[^>]*>([^<]+)<\/option>/g)].map((m) => m[1]);
    expect(options).toEqual(['Named in the request', 'work-loop', 'nuero', 'Not sure: investigate first', 'Triage this ticket (ND or NT key)', 'New repo…']);
    expect(html).not.toContain('Plan a phase');
    expect(read('src', 'app', 'renderer', 'Board.tsx')).not.toMatch(/PLAN_PHASE|PlanPhaseFields|startPlanPhase/);
  });

  it('has the text field, the Repo list and Start job, and no Project or Brief field', () => {
    expect(html).toContain('placeholder="ND-1244, or what you want done in plain words"');
    expect(html).toContain('<select id="start-repo"');
    expect(html).toContain('>Start job</button>');
    expect(html).toContain('On this laptop, now');
    expect(html).not.toMatch(/Project:|Brief|Browse…|Plan the/);
  });

  it('Start job sends the text and the picked repo through start, the ticket answer with it, as before', async () => {
    const { api, calls } = fakeApi();
    await sendNewJob(api, { text: 'ND-1244', repo: '', spec: null, ticket: undefined });
    await sendNewJob(api, { text: 'fix the export', repo: 'C:/r/nuero', spec: null, ticket: undefined });
    await sendNewJob(api, { text: 'look at ND-615 again', repo: '', spec: null, ticket: 'ND-615' });
    await sendNewJob(api, { text: 'look at ND-615 again', repo: '', spec: null, ticket: null });
    await sendNewJob(api, { text: 'fix the export', repo: 'C:/r/nuero', spec: null, ticket: undefined, hard: true });
    expect(calls).toEqual([
      ['start', 'ND-1244', null, undefined, false],
      ['start', 'fix the export', 'C:/r/nuero', undefined, false],
      ['start', 'look at ND-615 again', null, 'ND-615', false],
      ['start', 'look at ND-615 again', null, null, false],
      // The box's Hard: build and fix on Opus.
      ['start', 'fix the export', 'C:/r/nuero', undefined, true],
    ]);
  });

  it("passes start's ask back, so the box still asks \"Is this work on ND-…?\"", async () => {
    const ask = { ask: 'Is this work on ND-615?', ticketKey: 'ND-615' };
    const api = { start: vi.fn(async () => ask), startNewRepo: vi.fn() } as unknown as WorkLoopApi;
    expect(await sendNewJob(api, { text: 'look at ND-615 again', repo: '', spec: null, ticket: undefined })).toEqual(ask);
    const board = read('src', 'app', 'renderer', 'Board.tsx');
    expect(board).toContain('const result = await sendNewJob(window.workLoop, { text, repo, spec, ticket, hard });');
    expect(board).toContain('onClick={() => void start(ask.ticketKey)}');
    expect(board).toContain('onClick={() => void start(null)}');
  });

  it('New repo… still goes through startNewRepo, and only once its fields check', async () => {
    const { api, calls } = fakeApi();
    const spec = { name: 'tally', owner: 'Wardy-uk', kind: 'personal', starter: 'empty' } as never;
    await sendNewJob(api, { text: 'a finance tracker', repo: NEW_REPO, spec, ticket: undefined });
    expect(await sendNewJob(api, { text: 'a finance tracker', repo: NEW_REPO, spec: null, ticket: undefined })).toBe('Fill in the new repo first.');
    expect(calls).toEqual([['startNewRepo', 'a finance tracker', spec, false]]);
  });
});

describe('New project (checks 4 and 5)', () => {
  const html = renderToStaticMarkup(createElement(NewProject, { projects: ['ARIADNE'] }));

  it('shows Name, Goal, Brief with Browse…, and an optional Note', () => {
    expect(html).toContain('id="new-project-name"');
    expect(html).toContain('>Name</span>');
    expect(html).toContain('id="new-project-goal"');
    expect(html).toContain('Goal, in one line');
    expect(html).toContain('id="new-project-brief"');
    expect(html).toMatch(/Brief: the file&#x27;s full path/);
    expect(html).toContain('>Browse…</button>');
    expect(html).toContain('id="new-project-note"');
    expect(html).toContain('Note to the planner (optional)');
  });

  it('is in the box once New project is chosen, and New job is not', () => {
    const storage = memory();
    saveMode(() => storage, 'new-project');
    const box = renderBox(() => storage);
    expect(box).toContain('id="new-project-name"');
    expect(box).not.toContain('<select id="start-repo"');
    expect(box).not.toContain('>Start job</button>');
  });

  it('Plan the first phase is disabled until Name, Goal and Brief are filled; the note is optional', () => {
    expect(buttonTag(html, 'Plan the first phase')).toContain('disabled');
    const full = { name: 'Tally', goal: 'Track the money', brief: 'C:/v/Projects/Tally/brief.md', note: '' };
    expect(newProjectReady(full)).toBe(true);
    expect(newProjectReady({ ...full, note: 'one phase per lane' })).toBe(true);
    for (const blank of ['name', 'goal', 'brief'] as const) {
      expect(newProjectReady({ ...full, [blank]: '' }), blank).toBe(false);
      expect(newProjectReady({ ...full, [blank]: '   ' }), blank).toBe(false);
    }
    expect(newProjectReady(EMPTY_PROJECT)).toBe(false);
  });

  it('Plan the first phase sends the name, goal, brief and note to createProject', async () => {
    const { api, calls } = fakeApi();
    await sendNewProject(api, { name: 'Tally', goal: 'Track the money', brief: 'C:/v/brief.md', note: 'small jobs' });
    expect(calls).toEqual([['createProject', 'Tally', 'Track the money', 'C:/v/brief.md', 'small jobs']]);
    const src = read('src', 'app', 'renderer', 'NewProject.tsx');
    expect(src).toContain('await sendNewProject(window.workLoop, draft)');
  });

  it('Browse… fills the brief with the picked path, and a cancel leaves it as it was (check 13)', () => {
    const src = read('src', 'app', 'renderer', 'BriefFields.tsx');
    expect(src).toMatch(/const picked = await window\.workLoop\.pickBrief\(\);[\s\S]*if \(picked\) change\(\{ brief: picked \}\);/);
  });
});

describe('Open project (checks 8 and 9)', () => {
  it("each project's row has its name, goal, current phase and progress, and keep going on or off", () => {
    expect(projectRowOf(ariadne())).toEqual({ name: 'ARIADNE', goal: 'Run dev jobs as short sessions', phase: 'Phase 2 · 4 of 9 merged', keepGoing: 'keep going on' });
    expect(projectRowOf(empty('Tally'))).toEqual({ name: 'Tally', goal: 'Goal of Tally', phase: 'No phase planned yet', keepGoing: 'keep going off' });
    const html = renderToStaticMarkup(createElement(OpenProject, { projects: projectsView([ariadne(), empty('Tally')]), open: () => {} }));
    for (const text of ['ARIADNE', 'Run dev jobs as short sessions', 'Phase 2 · 4 of 9 merged', 'keep going on', 'Tally', 'Goal of Tally', 'No phase planned yet', 'keep going off']) {
      expect(html).toContain(`>${text}<`);
    }
  });

  it('lists a project file that does not load, and says so when there are none', () => {
    const html = renderToStaticMarkup(
      createElement(OpenProject, { projects: projectsView([], [{ file: 'broken.json', reason: "doesn't parse" }]), open: () => {} }),
    );
    expect(html).toContain('No projects yet');
    expect(html).toContain('broken.json: doesn&#x27;t parse');
  });

  it('is in the box once Open project is chosen; choosing a row opens its project', () => {
    const storage = memory();
    saveMode(() => storage, 'open-project');
    expect(renderBox(() => storage)).toContain('Phase 2 · 4 of 9 merged');
    expect(read('src', 'app', 'renderer', 'OpenProject.tsx')).toContain('onClick={() => open(p.name)}');
  });
});

describe('the project screen (checks 10, 11 and 12)', () => {
  const screen = (project = ariadne(), jobs: Job[] = []): string =>
    renderToStaticMarkup(createElement(ProjectScreen, { project, jobs, open: () => {}, back: () => {} }));

  it('shows the project full size: its phases, planned jobs with Start / Skip / Start anyway / the job link, and the switch', () => {
    const html = screen();
    expect(html).toContain('class="project panel full"');
    expect(html).toContain('<h1>ARIADNE</h1>');
    expect(html).toContain('<strong>Engine</strong>');
    expect(html).toContain('<strong>Projects</strong>');
    expect(html).toContain('>Start</button>');
    expect(html).toContain('>Skip</button>');
    expect(html).toContain('>Start anyway</button>');
    expect(html).toContain('>Building</button>'); // B3's job, building: its link
    expect(html).toContain('>merged</button>');
    expect(html).toMatch(/<input type="checkbox" checked=""\/>\s*Keep going/);
  });

  it('has Plan the next phase with Brief, Browse… and Note', () => {
    const html = screen(ariadne({ phases: ariadne().phases.slice(0, 1) }));
    expect(html).toContain('>Plan the next phase</h2>');
    expect(html).toContain('id="plan-next-brief"');
    expect(html).toContain('>Browse…</button>');
    expect(html).toContain('id="plan-next-note"');
    expect(html).toContain('>Plan the next phase</button>');
  });

  it('Plan the next phase sends that project, the brief and the note', async () => {
    const { api, calls } = fakeApi();
    await sendPlanNext(api, 'ARIADNE', { brief: 'C:/v/next.md', note: 'B3 first' });
    expect(calls).toEqual([['planNextPhase', 'ARIADNE', 'C:/v/next.md', 'B3 first']]);
    expect(planNextReady({ brief: ' ', note: 'x' })).toBe(false);
    expect(planNextReady({ brief: 'C:/v/next.md', note: '' })).toBe(true);
    expect(read('src', 'app', 'renderer', 'ProjectScreen.tsx')).toContain('await sendPlanNext(window.workLoop, project.name, draft)');
  });

  it('with a phase unfinished, says so, and planning another needs a second click', () => {
    const html = screen();
    expect(html).toContain('Phase 2 (Projects) has 5 jobs not merged yet.');
    expect(html).toContain('>Plan the next phase</button>');
    expect(planNextButton(['Phase 2 has 5 jobs not merged yet.'], false)).toEqual({ label: 'Plan the next phase', go: false });
    expect(planNextButton(['Phase 2 has 5 jobs not merged yet.'], true)).toEqual({ label: 'Plan another anyway', go: true });
    expect(read('src', 'app', 'renderer', 'ProjectScreen.tsx')).toMatch(/if \(!button\.go\) \{\s*setArmed\(true\);\s*return;/);
  });

  it('with a planning job for it still open, says so', () => {
    const plan = {
      ...createJob(
        { id: 'job-p1', request: 'Plan a phase', title: 'Plan ARIADNE: next', kind: 'plan-phase', repoPath: '', baseBranch: '', planning: { project: 'ariadne', brief: 'C:/v/b.md' } },
        AT,
      ),
      stage: 'plan' as const,
    };
    const allMerged = ariadne({ phases: ariadne().phases.slice(0, 1) });
    const html = renderToStaticMarkup(createElement(PlanNextPhase, { project: allMerged, jobs: [plan] }));
    expect(html).toContain('A planning job for this project is still open: Plan ARIADNE: next.');
  });

  it('with every phase merged and no planning job open, plans on the first click', () => {
    const allMerged = ariadne({ phases: ariadne().phases.slice(0, 1) });
    const html = renderToStaticMarkup(createElement(PlanNextPhase, { project: allMerged, jobs: [] }));
    expect(html).not.toContain('not merged yet');
    expect(html).not.toContain('role="note"');
    expect(planNextButton([], false)).toEqual({ label: 'Plan the next phase', go: true });
  });
});

describe('the Add a repo tab', () => {
  /** The box's panel only, so a tab's own label doesn't count as the panel's. */
  const panelOf = (html: string): string => html.slice(html.indexOf('role="tabpanel"'));
  const onAddRepo = (): ReturnType<typeof memory> => {
    const storage = memory();
    saveMode(() => storage, 'add-repo');
    return storage;
  };

  it('is a mode, and is remembered as the others are; an unknown value still gives New job', () => {
    expect(modeOf('add-repo')).toBe('add-repo');
    expect(modeOf('add-a-repo')).toBe('new-job');
    const storage = onAddRepo();
    expect(storage.items.get(BOX_MODE_KEY)).toBe('add-repo');
    expect(loadMode(() => storage)).toBe('add-repo');
    expect(selectedTab(renderBox(() => storage))).toBe('Add a repo');
  });

  it('shows the form at once: The repo, Clone URL, Business repo or personal? and Clone; no Close and no link', () => {
    const panel = panelOf(renderBox(() => onAddRepo()));
    expect(panel).toContain('>The repo</span>');
    expect(panel).toContain('>Clone it</option>');
    expect(panel).toContain('>Already cloned</option>');
    expect(panel).toContain('>Clone URL</span>');
    expect(panel).toContain('>Business repo or personal?</span>');
    expect(panel).toContain('>Clone</button>');
    expect(buttonTag(panel, 'Clone')).toContain('disabled');
    expect(panel).not.toContain('>Close</button>');
    expect(panel).not.toContain('>Add a repo</button>');
    expect(panel).not.toContain('<select id="start-repo"');
    expect(panel).not.toContain('>Start job</button>');
  });

  it('choosing New job after it shows the text field, the Repo list and Start job, as before', () => {
    const storage = onAddRepo();
    saveMode(() => storage, 'new-job');
    const html = renderBox(() => storage);
    expect(selectedTab(html)).toBe('New job');
    expect(html).toContain('placeholder="ND-1244, or what you want done in plain words"');
    expect(html).toContain('<select id="start-repo"');
    expect(html).toContain('>Start job</button>');
    expect(html).not.toContain('>Clone URL</span>');
  });

  it('is gone from the Up next column', () => {
    const upNext: UpNextView = { suggestion: null, askOthers: 0, readAt: AT, reading: false, error: null, signIn: null, accountHold: null, product: null, repoPath: null };
    const html = renderToStaticMarkup(createElement(UpNextColumn, { state: { ...boxState(), jobs: [], upNext } as unknown as AppState }));
    expect(html).toContain('Up next');
    expect(html).not.toContain('Add a repo');
    expect(html).not.toContain('Clone URL');
    expect(read('src', 'app', 'renderer', 'UpNextColumn.tsx')).not.toContain('AddRepo');
  });

  it("keeps its link and Close where it is filled in for its context: an investigation's found repo, a project's step", () => {
    const url = 'https://github.com/PropertyTechnology/leadpro-admin.git';
    // RepoFound's use: open, with the found URL in it, and Close.
    const found = renderToStaticMarkup(createElement(AddRepo, { initialUrl: url, startOpen: true }));
    expect(found).toContain(`value="${url}"`);
    expect(found).toContain('>Close</button>');
    expect(found).toContain('>Clone</button>');
    // Projects' use: the link, which opens the form with the URL filled in.
    const step = renderToStaticMarkup(createElement(AddRepo, { initialUrl: url }));
    expect(step).toContain('>Add a repo</button>');
    expect(step).not.toContain('Clone URL');
    expect(read('src', 'app', 'renderer', 'RepoFound.tsx')).toContain('<AddRepo initialUrl={isCloneUrl(repo) ? repo : \'\'} startOpen />');
    expect(read('src', 'app', 'renderer', 'Projects.tsx')).toContain("<AddRepo initialUrl={job.cloneUrl ?? ''} />");
  });
});

describe('Browse… (check 13)', () => {
  it("starts in the user's Documents folder when it is there, else wherever the picker opens", () => {
    const documents = join('C:/Users/someone', 'Documents');
    expect(briefsDir(documents, (p) => p === documents)).toBe(documents);
    expect(briefsDir(documents, () => false)).toBeNull();
    expect(briefsDir('', () => true)).toBeNull();
  });

  it('opens a file picker for one file there, and gives null on cancel', () => {
    const main = read('src', 'app', 'main.ts');
    const handler = main.slice(main.indexOf('ipcMain.handle(CHANNELS.pickBrief'), main.indexOf('});', main.indexOf('ipcMain.handle(CHANNELS.pickBrief')));
    expect(handler).toContain("properties: ['openFile']");
    expect(handler).toContain("briefsDir(app.getPath('documents'), existsSync)");
    expect(handler).toContain('defaultPath: start');
    expect(handler).toContain('picked.canceled ? null : (picked.filePaths[0] ?? null)');
  });
});

describe("the start form's Hard field (check 8)", () => {
  const html = renderBox(() => memory());
  const hard = /<label class="field hard"[^>]*>.*?<\/label>/s.exec(html)?.[0] ?? '';

  it('is built like the Run field: its label span first, then one non-wrapping row holding the checkbox and its text', () => {
    expect(hard).not.toBe('');
    expect(hard).toMatch(/^<label class="field hard" title="Build and fix run on Opus, high, whatever Options says for them"><span>Hard<\/span><span class="fixed"><input type="checkbox"[^>]*\/> build and fix on Opus<\/span><\/label>$/);
    // Run, beside it, is the same shape: a span label, then a .fixed row.
    expect(html).toContain('<div class="field"><span>Run</span><span class="fixed">On this laptop, now</span></div>');
  });

  it("styles that row as a 40px nowrap flex row, and leaves the shared .check rule (add-job form, project line) alone", () => {
    const css = read('src', 'app', 'renderer', 'styles.css');
    expect(css).toContain('.field .fixed { height: 40px; display: flex; align-items: center; }');
    expect(css).toContain('.field.hard .fixed { gap: 6px; white-space: nowrap; }');
    expect(css).toContain('.field.hard input { height: auto; width: auto; padding: 0; margin: 0; }');
    expect(css).toContain('.check { display: flex; align-items: center; gap: 6px; font-size: 12px; }');
    expect(css).toContain('.add-job-form label.check { flex-basis: auto; margin: 0; font-weight: normal; }');
    expect(css).toContain('.project-next button, .project-line .check { flex: none; }');
    // Repo's refresh link is not a 40px button (it lifted the Repo label above Run and Hard).
    expect(css).toContain('.start-row button.link { height: auto; }');
    // The Hard field no longer uses .check, which centred the label above the inputs.
    expect(hard).not.toMatch(/class="[^"]*\bcheck\b/);
  });
});

describe('the project order Nick drags the main screen into (checks 1 to 4)', () => {
  const p = (name: string): { name: string } => ({ name });
  const names = (list: { name: string }[]): string[] => list.map((x) => x.name);
  const memory = (): ModeStorage & { items: Map<string, string> } => {
    const items = new Map<string, string>();
    return { items, getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) };
  };

  it('puts saved names first in saved order, the rest after in their own order (check 1)', () => {
    expect(names(orderProjects([p('a'), p('b'), p('c')], ['b', 'a']))).toEqual(['b', 'a', 'c']);
  });

  it('matches without regard to case, ignores unknown names, and never drops or repeats one (check 2)', () => {
    const list = [p('Alpha'), p('Beta'), p('Gamma')];
    expect(names(orderProjects(list, ['GAMMA', 'nobody', 'alpha']))).toEqual(['Gamma', 'Alpha', 'Beta']);
    expect(orderProjects(list, [])).toEqual(list);
    const twice = orderProjects(list, ['beta', 'Beta', 'BETA', 'gamma']);
    expect(names(twice)).toEqual(['Beta', 'Gamma', 'Alpha']);
    expect(twice).toHaveLength(list.length);
  });

  it('moves a name before another, or to the end; itself or an unknown name changes nothing (check 3)', () => {
    expect(reorderNames(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(reorderNames(['a', 'b', 'c'], 'a', null)).toEqual(['b', 'c', 'a']);
    expect(reorderNames(['a', 'b', 'c'], 'a', 'c')).toEqual(['b', 'a', 'c']);
    expect(reorderNames(['a', 'b', 'c'], 'b', 'b')).toEqual(['a', 'b', 'c']);
    expect(reorderNames(['a', 'b', 'c'], 'x', 'a')).toEqual(['a', 'b', 'c']);
    expect(reorderNames(['a', 'b', 'c'], 'a', 'x')).toEqual(['a', 'b', 'c']);
  });

  it('loads [] for nothing, bad JSON, a non-list or a broken storage, and round-trips a saved list (check 4)', () => {
    const storage = memory();
    expect(loadProjectOrder(() => storage)).toEqual([]);
    for (const bad of ['{not json', '{}', '[1]', '["a", 2]', '"a"', 'null']) {
      storage.items.set(PROJECT_ORDER_KEY, bad);
      expect(loadProjectOrder(() => storage), bad).toEqual([]);
    }
    const throwing: ModeStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    };
    expect(loadProjectOrder(() => throwing)).toEqual([]);
    expect(loadProjectOrder(() => null)).toEqual([]);
    expect(loadProjectOrder(() => undefined)).toEqual([]);
    expect(() => saveProjectOrder(() => throwing, ['a'])).not.toThrow();
    expect(() => saveProjectOrder(() => null, ['a'])).not.toThrow();
    saveProjectOrder(() => storage, ['b', 'a']);
    expect(loadProjectOrder(() => storage)).toEqual(['b', 'a']);
  });
});
