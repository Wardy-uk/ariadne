// Up next's Add to project: the fourth button on the card, which only opens a project's Add a job on From Jira with the
// ticket found and ticked. Adding, refusing and the Jira read are Add a job's own, so these tests hold the button, the
// choice, the tick, what adding makes, the ticket leaving Up next, and that nothing starts or is written to Jira.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppState, WorkLoopApi } from '../../src/app/api.js';
import { AddJob, ApiProvider } from '../../src/app/screens.js';
import { ProjectChoice, UpNextColumn } from '../../src/app/renderer/UpNextColumn.js';
import { createJob } from '../../src/core/job.js';
import {
  type PlannedView,
  type ProjectView,
  addToProjectStep,
  keysToTick,
  openProjectsOf,
  projectTicketKeys,
  ticketHome,
  ticketHomeLine,
} from '../../src/core/project.js';
import { type Candidate, busyKeys, pickNext } from '../../src/core/upnext.js';
import { type WorkItemRow, plannedDraftOf } from '../../src/core/workitem.js';
import { Projects, addPlanned } from '../../src/runner/projects.js';
import type { UpNextView } from '../../src/runner/upnext.js';
import { Store } from '../../src/store/store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// Line endings normalised: a checkout on Windows may have CRLF.
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');
const AT = '2026-12-14T10:00:00.000Z';

function planned(id: string, over: Partial<PlannedView> = {}): PlannedView {
  return {
    id,
    request: `Request ${id}`,
    repo: 'r1',
    doneWhen: 'x',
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
  };
}

function project(name: string, jobs: PlannedView[]): ProjectView {
  return {
    name,
    goal: 'A goal',
    file: `${name.toLowerCase()}.json`,
    keepGoing: false,
    phases: [{ name: 'Now', progress: { name: 'Now', planned: jobs.length, running: 0, merged: 0, wont: 0 }, jobs }],
  };
}

const finished = project('Finished', [planned('F1', { state: 'merged' }), planned('F2', { state: 'merged', done: 'done elsewhere' })]);
const empty: ProjectView = { name: 'Fresh', goal: 'Start', file: 'fresh.json', keepGoing: false, phases: [] };
const busy = project('Busy', [planned('B1', { state: 'merged' }), planned('B2')]);
const other = project('Other', [planned('O1', { state: 'running' })]);

const candidate: Candidate = {
  key: 'ND-7',
  summary: 'Fix the thing',
  status: 'To Do',
  priority: 'Major',
  created: '2026-12-01T10:00:00Z',
  tier: 'mine',
  order: 0,
  overdueNt: null,
};

const upNext: UpNextView = {
  suggestion: { candidate, reason: 'Yours · Major · To Do' },
  askOthers: 0,
  readAt: AT,
  reading: false,
  error: null,
  signIn: null,
  accountHold: null,
  product: null,
  repoPath: null,
};

const stateOf = (projects: ProjectView[]): AppState =>
  ({ repos: [{ name: 'r1', path: 'C:/r/r1' }], jobs: [], upNext, projects: { projects, errors: [] } }) as unknown as AppState;

// A window API that records every call: Add to project must make none of its own.
function recordingApi() {
  const calls: string[] = [];
  const api = new Proxy({} as WorkLoopApi, {
    get: (_t, name) => (name === 'then' ? undefined : () => (calls.push(String(name)), Promise.resolve(null))),
  });
  return { api, calls };
}

const draw = (state: AppState, openProject?: (name: string, keys: string[]) => void): string => {
  const { api } = recordingApi();
  return renderToStaticMarkup(createElement(ApiProvider, { api }, createElement(UpNextColumn, { state, ...(openProject ? { openProject } : {}) })));
};
const buttonTag = (html: string, label: string): string => {
  const at = html.indexOf(`>${label}</button>`);
  expect(at, `a ${label} button`).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf('<button', at), at);
};

describe('the Up next card', () => {
  it('shows Add to project beside Start, Skip and Not mine when its host gives openProject', () => {
    const html = draw(stateOf([busy]), () => {});
    for (const label of ['Start', 'Skip', 'Not mine', 'Add to project']) expect(html).toContain(`>${label}</button>`);
    // After Not mine, in the same row of buttons.
    expect(html.indexOf('>Not mine</button>')).toBeLessThan(html.indexOf('>Add to project</button>'));
    expect(buttonTag(html, 'Add to project')).not.toContain('disabled');
  });

  it('has no Add to project in a host that gives no openProject', () => {
    const html = draw(stateOf([busy]));
    expect(html).toContain('>Not mine</button>');
    expect(html).not.toContain('Add to project');
  });

  it('is greyed with its reason when no project is open', () => {
    const html = draw(stateOf([finished]), () => {});
    const tag = buttonTag(html, 'Add to project');
    expect(tag).toContain('disabled');
    expect(tag).toContain('title="No open project"');
    expect(buttonTag(draw(stateOf([]), () => {}), 'Add to project')).toContain('title="No open project"');
  });
});

describe('which project: one goes straight there, several ask first', () => {
  it('openProjectsOf leaves out a project whose planned jobs are all merged or done elsewhere', () => {
    expect(openProjectsOf([finished, empty, busy, other]).map((p) => p.name)).toEqual(['Fresh', 'Busy', 'Other']);
    expect(openProjectsOf([finished])).toEqual([]);
    expect(openProjectsOf([])).toEqual([]);
  });

  it('a project with no jobs yet, or any unmerged one, is open; ended and waiting jobs count as unmerged', () => {
    expect(openProjectsOf([empty]).map((p) => p.name)).toEqual(['Fresh']);
    for (const state of ['planned', 'offered', 'waiting', 'running', 'ended'] as const) {
      expect(openProjectsOf([project('P', [planned('P1', { state })])])).toHaveLength(1);
    }
  });

  it('with exactly one open project a click opens it at once; with none nothing opens; with several it asks', () => {
    expect(addToProjectStep(openProjectsOf([finished, busy]))).toEqual({ step: 'open', project: 'Busy' });
    expect(addToProjectStep(openProjectsOf([finished]))).toEqual({ step: 'none' });
    expect(addToProjectStep(openProjectsOf([busy, other]))).toEqual({ step: 'choose' });
  });

  it('the click opens the project with the key only for the one-project step, and only through openProject', () => {
    const src = read('src', 'app', 'renderer', 'UpNextColumn.tsx');
    expect(src).toContain("if (next.step === 'open') openProject(next.project, [key]);");
    expect(src).toContain("else if (next.step === 'choose') setChoosing(!choosing);");
    // The choice calls openProject only from its Open button.
    expect(src).toContain('openProject(name, [key]);');
    expect(src.match(/openProject\(/g)).toHaveLength(2);
  });

  it('the choice lists the open projects, with Open and Cancel, and opens nothing by being drawn', () => {
    const open = vi.fn();
    const html = renderToStaticMarkup(createElement(ProjectChoice, { names: ['Busy', 'Other'], open, cancel: () => {} }));
    expect(html).toContain('<option value="Busy"');
    expect(html).toContain('<option value="Other"');
    expect(html).toContain('>Open</button>');
    expect(html).toContain('>Cancel</button>');
    expect(open).not.toHaveBeenCalled();
  });

  it('Board gives the card openProject with the tick on, so Add a job opens with the ticket ticked', () => {
    const board = read('src', 'app', 'renderer', 'Board.tsx');
    expect(board).toContain('openProject={(name, keys) => openProject(name, keys, true)}');
    const main = read('src', 'app', 'renderer', 'main.tsx');
    expect(main).toContain('const openProject = (name: string, newKeys?: string[], tick = false): void => {');
    expect(main).toContain('tickKeys={projectTick}');
    expect(read('src', 'app', 'renderer', 'ProjectScreen.tsx')).toContain('tickInitial={tickKeys}');
  });
});

describe('Add a job on From Jira, opened for the ticket', () => {
  const row: WorkItemRow = {
    key: 'ND-7',
    summary: 'Fix the thing',
    status: 'To Do',
    priority: 'Major',
    parent: { key: 'ND-1', summary: 'The big epic', type: 'Epic' },
    links: [{ type: 'blocks', key: 'ND-610', summary: 'Other', status: 'In Progress' }],
  };

  it('opens on From Jira with the key in the box and the project it was opened for', () => {
    const { api } = recordingApi();
    const html = renderToStaticMarkup(
      createElement(
        ApiProvider,
        { api },
        createElement(AddJob, { project: busy, projects: [busy], repos: [], initialKeys: ['ND-7'], tickInitial: true, hold: null, close: () => {} }),
      ),
    );
    expect(html).toContain('value="ND-7"');
    expect(html).toContain('aria-selected="true"');
    expect(html).not.toContain('Will be B3');
  });

  it('ticks the found ticket when opened for it, and ticks nothing for a kept search', () => {
    expect(keysToTick(['ND-7'], [busy], true)).toEqual(['ND-7']);
    expect(keysToTick(['ND-7'], [busy], false)).toEqual([]);
  });

  it('does not tick a ticket a project already has: it stays greyed with where it is', () => {
    const has = project('Has', [planned('H1', { state: 'offered' }), { ...planned('H2'), ticket: 'ND-7' }]);
    expect(keysToTick(['ND-7', 'nd-8'], [has], true)).toEqual(['nd-8']);
    expect(ticketHome([has], 'nd-7')).toEqual({ project: 'Has', id: 'H2' });
  });

  it('AddJob ticks the found rows through keysToTick, only when asked, and shows the row\'s parent and links lines', () => {
    const src = read('src', 'app', 'renderer', 'AddJob.tsx');
    expect(src).toContain("void find('keys', initialKeys.join(' '), tickInitial)");
    expect(src).toContain('setTicked(keysToTick(found.rows.map((r) => r.key), projects, ticking));');
    // A search typed by hand still lists and ticks nothing: Find calls it without the third argument.
    expect(src).toContain("void find(mode, text)");
    expect(src).toContain('{parent && <span className="muted small">{parent}</span>}');
    expect(src).toContain('{links && <span className="muted small">{links}</span>}');
    expect(row.parent?.key).toBe('ND-1');
  });
});

describe('adding the ticked ticket', () => {
  let dir: string;
  let store: Store;
  const REPOS = [{ name: 'r1', path: 'C:/r/r1' }];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'work-loop-add-to-project-'));
    store = new Store(join(dir, 'jobs.sqlite'));
    mkdirSync(join(dir, 'projects'), { recursive: true });
    writeFileSync(
      join(dir, 'projects', 'ariadne.json'),
      JSON.stringify({
        name: 'Ariadne',
        goal: 'Run dev jobs',
        phases: [
          {
            name: 'Now',
            jobs: [
              { id: 'D18', request: 'Must one', repo: 'r1', dependsOn: [], doneWhen: 'x', moscow: 'must' },
              { id: 'D19', request: 'Should one', repo: 'r1', dependsOn: [], doneWhen: 'x' },
              { id: 'D20', request: 'Could one', repo: 'r1', dependsOn: [], doneWhen: 'x', moscow: 'could' },
            ],
          },
        ],
      }),
    );
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const item = { key: 'ND-7', summary: 'Fix the thing', priority: 'Critical', description: 'It breaks on Tuesdays.', acceptance: 'It no longer breaks.' };

  it('makes a planned job with the ticket, request, done when and rating as Add a job builds them, offered, at its band\'s end', () => {
    const adds: unknown[] = [];
    const projects = new Projects({
      dataDir: dir,
      store,
      add: async (input) => (adds.push(input), createJob({ id: 'x', request: 'x', kind: 'build', repoPath: 'x', baseBranch: 'main' }, AT)),
      repos: () => REPOS,
      now: () => new Date(AT),
    });
    expect(projects.add('Ariadne', 'Now', [plannedDraftOf(item, 'r1')])).toBeNull();
    const view = projects.views().projects.find((p) => p.name === 'Ariadne');
    const jobs = view?.phases[0]?.jobs ?? [];
    // Critical is a Must: after the last Must, before the Should and the Could.
    expect(jobs.map((j) => j.id)).toEqual(['D18', 'D21', 'D19', 'D20']);
    const added = jobs[1];
    expect(added).toMatchObject({
      id: 'D21',
      ticket: 'ND-7',
      request: 'Fix the thing\n\nIt breaks on Tuesdays.',
      doneWhen: 'It no longer breaks.',
      moscow: 'must',
      state: 'offered',
      jobId: null,
    });
    // Planning only: no job was started, none was saved.
    expect(adds).toEqual([]);
    expect(store.allJobs()).toEqual([]);
  });

  it('refuses a ticket already in a project, naming where it is, and writes nothing', () => {
    expect(addPlanned(dir, 'Ariadne', 'Now', [plannedDraftOf(item, 'r1')], REPOS)).toEqual({ ids: ['D21'] });
    const before = readFileSync(join(dir, 'projects', 'ariadne.json'), 'utf8');
    const said = addPlanned(dir, 'Ariadne', 'Now', [plannedDraftOf(item, 'r1')], REPOS);
    // Where it is, and, since that is this same project, the offer to add it as a further part.
    expect(said).toBe(`${ticketHomeLine('ND-7', { project: 'Ariadne', id: 'D21' })}. Add as part 2?`);
    expect(said).toBe('ND-7 is already in Ariadne as D21. Add as part 2?');
    expect(readFileSync(join(dir, 'projects', 'ariadne.json'), 'utf8')).toBe(before);
  });
});

describe('Up next stops suggesting an added ticket', () => {
  const NOW = new Date('2026-12-14T10:00:00Z');
  const cs: Candidate[] = [candidate, { ...candidate, key: 'ND-8', summary: 'Another', order: 1 }];
  const withTicket = project('Ariadne', [{ ...planned('D21'), ticket: 'ND-7' }]);
  const pickKey = (set: Set<string>): string | null => pickNext(cs, [], set, NOW, true).suggestion?.candidate.key ?? null;

  it('projectTicketKeys lists every planned job\'s ticket, upper case, across projects', () => {
    const lower = project('Other', [{ ...planned('O1'), ticket: 'nd-9' }, planned('O2')]);
    expect(projectTicketKeys([withTicket, lower])).toEqual(new Set(['ND-7', 'ND-9']));
    expect(projectTicketKeys([busy])).toEqual(new Set());
  });

  it('with it in the busy set, pickNext skips that ticket and still suggests another', () => {
    expect(pickKey(busyKeys([]))).toBe('ND-7');
    expect(pickKey(busyKeys([], [withTicket]))).toBe('ND-8');
    expect(pickKey(busyKeys([], [busy]))).toBe('ND-7');
  });

  it('main.ts builds the busy set with the projects (Up next picks again on every view, so the window sees it)', () => {
    expect(read('src', 'app', 'main.ts')).toContain('busyKeys: () => busyKeys(store.allJobs(), projects.views().projects),');
  });
});

describe('Add to project starts nothing and writes nothing to Jira', () => {
  it('the card\'s button handler calls only openProject: no api call, no start, no add, no write', () => {
    const src = read('src', 'app', 'renderer', 'UpNextColumn.tsx');
    const at = src.indexOf('Add to project\n');
    const block = src.slice(src.lastIndexOf('{openProject && (', at), at);
    expect(block).toContain('openProject(next.project, [key])');
    expect(block).not.toMatch(/api\.|window\.workLoop|upNextStart|projectStart|projectAdd|workItems/);
    // The project choice is plain buttons over openProject too.
    const choice = src.slice(src.indexOf('export function ProjectChoice'));
    expect(choice).not.toMatch(/api\.|window\.workLoop|useApi|useHostWindow/);
  });

  it('drawing the card makes no api call at all', () => {
    const { api, calls } = recordingApi();
    renderToStaticMarkup(createElement(ApiProvider, { api }, createElement(UpNextColumn, { state: stateOf([busy, other]), openProject: () => {} })));
    expect(calls).toEqual([]);
  });

  it('opening the form makes only the read-only lookup, never a write or a start', () => {
    const src = read('src', 'app', 'renderer', 'AddJob.tsx');
    const find = src.slice(src.indexOf('const find = async'), src.indexOf('// Read and check'));
    expect(find).toContain('workItemsFind');
    expect(find).not.toMatch(/projectAdd|projectStart|upNextStart|jira|twg/i);
  });
});

describe('docs/pilot.md', () => {
  it('lists four actions on the Up next card and says what Add to project does', () => {
    const pilot = read('docs', 'pilot.md');
    expect(pilot).toContain('four actions');
    for (const word of ['**Start**', '**Skip**', '**Not mine**', '**Add to project**']) expect(pilot).toContain(word);
    expect(pilot).toContain('ith one\nopen project it goes straight there; with several it asks which first');
    expect(pilot).toContain('ticket already found and ticked');
    expect(pilot).toContain('starts no job and writes nothing to Jira');
    expect(pilot).toContain('Up next stops suggesting it');
  });
});
