import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  ALL_MERGED_CONFIRM,
  BLOCKER_ASKS,
  BLOCKER_CARD,
  type GoalsApi,
  type GoalsPanel,
  boxAction,
  confirmCall,
  goalRowsOf,
  goalsPanelOf,
  rankCall,
  reorderIds,
  routeLayoutOf,
  servesLine,
  setDirCall,
} from '../../src/app/goals.js';
import { ApiProvider, GoalScreen, Goals, GoalsDirField, JobCard, JobScreen, boardOf } from '../../src/app/screens.js';
import type { WorkLoopApi } from '../../src/app/api.js';
import { type Goal, type GoalsRead, goalsOf, longestChainKeys, routeOf } from '../../src/core/goals.js';
import { type Job, createJob } from '../../src/core/job.js';
import type { ResolvedPlanned, ResolvedProject } from '../../src/core/project.js';

const T0 = '2026-12-17T09:00:00.000Z';
const none = new Set<string>();

const planned = (id: string, dependsOn: string[] = [], over: Partial<ResolvedPlanned> = {}): ResolvedPlanned => ({
  id,
  request: `Do ${id}`,
  repo: 'r1',
  dependsOn,
  doneWhen: `${id} is done`,
  repoPath: 'C:/r/r1',
  problem: null,
  ...over,
});
const projectOf = (name: string, jobs: ResolvedPlanned[]): ResolvedProject => ({ name, goal: '', file: `${name}.json`, phases: [{ name: 'One', jobs }] });

let n = 0;
function jobFor(project: string, id: string, over: Partial<Job> = {}): Job {
  n++;
  return { ...createJob({ id: `job-${n}`, request: `Do ${id}`, kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main', project: { project, plannedId: id } }, T0), ...over };
}
const merged: Partial<Job> = { stage: 'done', closed: null, prUrl: 'https://x/pr/1' };
const asking: Partial<Job> = { waiting: { kind: 'question', text: 'which one?' } };

const goal = (id: string, name: string, ...targets: string[]): Goal => ({
  id,
  name,
  doneWhen: `${name} is done`,
  targets: targets.map((t) => ({ project: t.split('/')[0] ?? '', id: t.split('/')[1] ?? '' })),
});
const readOf = (goals: Goal[], order: string[], confirmed: string[] = []): GoalsRead => ({ goals, errors: [], index: { order, confirmed } });

/** React puts a comment between two adjacent text nodes; the tests read the text. */
const text = (html: string): string => html.replace(/<!-- -->/g, '');

const noApi = {} as WorkLoopApi;
const draw = (element: ReturnType<typeof createElement>, api: WorkLoopApi = noApi): string => text(renderToStaticMarkup(createElement(ApiProvider, { api }, element)));

// B (ranked first): B1 merged, B2 offered (next), B3 needs B2 and its job waits on a card: 1 of 3 merged, 1 waiting, a chain of 2.
// A: A1 and A2 both merged, not confirmed yet.
const rowsFixture = (confirmed: string[] = []) => {
  const projects = [
    projectOf('b', [planned('B1'), planned('B2', ['B1']), planned('B3', ['B2'])]),
    projectOf('a', [planned('A1'), planned('A2', ['A1'])]),
  ];
  const jobs = [jobFor('b', 'B1', merged), jobFor('b', 'B3', asking), jobFor('a', 'A1', merged), jobFor('a', 'A2', merged)];
  const view = goalsOf(readOf([goal('a', 'A', 'a/A2'), goal('b', 'B', 'b/B3')], ['b', 'a'], confirmed), projects, jobs, none);
  return { projects, jobs, view };
};

describe('the Goals rows (check 1)', () => {
  it('come in rank order with merged of total, percent, next job, waiting and chain length', () => {
    const rows = goalRowsOf(rowsFixture().view);
    expect(rows.map((r) => r.id)).toEqual(['b', 'a']);
    expect(rows[0]).toMatchObject({ name: 'B', merged: 1, total: 3, percent: 33, next: 'b/B2', waiting: 1, longest: 2, state: 'open', confirmable: false, confirmed: false });
    // A goal with no offered job shows no next job.
    expect(rows[1]).toMatchObject({ name: 'A', merged: 2, total: 2, percent: 100, next: null, waiting: 0, longest: 0 });
  });

  it('the screen draws them in that order: name, "1 of 3 merged" with a bar at 33%, next, waiting, chain; no next for A', () => {
    const { jobs, view } = rowsFixture();
    const panel = goalsPanelOf(view, jobs, 'C:\\data\\goals', 'C:\\data\\goals', null);
    const html = draw(createElement(Goals, { panel, openGoal: () => {} }));
    const at = (s: string): number => html.indexOf(s);
    expect(at('>B<')).toBeGreaterThan(-1);
    expect(at('>B<')).toBeLessThan(at('>A<'));
    expect(html).toContain('1 of 3 merged');
    expect(html).toContain('value="33"');
    for (const [a, b] of [
      ['1 of 3 merged', 'next: b/B2'],
      ['next: b/B2', '1 waiting on you'],
      ['1 waiting on you', 'longest chain 2'],
    ] as const) {
      expect(at(a), `${a} before ${b}`).toBeLessThan(at(b));
    }
    expect(html.match(/next: /g)).toHaveLength(1);
  });

  it('a goal with a missing job is never "All merged"', () => {
    const view = goalsOf(readOf([goal('m', 'M', 'p/X1', 'p/GONE')], []), [projectOf('p', [planned('X1')])], [jobFor('p', 'X1', merged)], none);
    const [row] = goalRowsOf(view);
    expect(row).toMatchObject({ merged: 1, total: 2, state: 'open', confirmable: false, missing: ['p/GONE'] });
  });
});

describe('dragging re-ranks (check 2)', () => {
  it('reorderIds moves one id; the same place or out of range changes nothing', () => {
    expect(reorderIds(['b', 'a'], 1, 0)).toEqual(['a', 'b']);
    expect(reorderIds(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(reorderIds(['b', 'a'], 1, 1)).toBeNull();
    expect(reorderIds(['b', 'a'], 2, 0)).toBeNull();
    expect(reorderIds(['b', 'a'], 0, -1)).toBeNull();
    expect(reorderIds(['b', 'a'], 0.5, 1)).toBeNull();
  });

  it('dropping the second row on the first calls goalsRank once with [a, b]; a drop on itself sends nothing', async () => {
    const goalsRank = vi.fn(async (_ids: string[]): Promise<string | null> => null);
    const api: GoalsApi = { goalsRank };
    expect(await rankCall(api, ['b', 'a'], 1, 0)).toBeNull();
    expect(goalsRank).toHaveBeenCalledTimes(1);
    expect(goalsRank).toHaveBeenCalledWith(['a', 'b']);
    expect(await rankCall(api, ['b', 'a'], 1, 1)).toBeNull();
    expect(goalsRank).toHaveBeenCalledTimes(1);
  });

  it("a refusal, a rejection or a host with no such call comes back as one line", async () => {
    expect(await rankCall({ goalsRank: async () => 'can\'t write _index.md: nope' }, ['b', 'a'], 1, 0)).toBe("can't write _index.md: nope");
    expect(await rankCall({ goalsRank: () => Promise.reject(new Error('ipc closed')) }, ['b', 'a'], 1, 0)).toBe('ipc closed');
    expect(await rankCall({}, ['b', 'a'], 1, 0)).toMatch(/can't change goals/);
  });

  it('the rows are draggable', () => {
    const { jobs, view } = rowsFixture();
    const html = draw(createElement(Goals, { panel: goalsPanelOf(view, jobs, '/g', '/g', null), openGoal: () => {} }));
    expect(html.match(/draggable="true"/g)).toHaveLength(2);
  });
});

describe('confirming (check 3)', () => {
  it('a fully merged, unconfirmed goal says "All merged: confirm?" with a Confirm button and is still open', () => {
    const { jobs, view } = rowsFixture();
    const [, a] = goalRowsOf(view);
    expect(a).toMatchObject({ state: 'all-merged', confirmable: true, confirmed: false });
    const html = draw(createElement(Goals, { panel: goalsPanelOf(view, jobs, '/g', '/g', null), openGoal: () => {} }));
    expect(html).toContain(ALL_MERGED_CONFIRM);
    expect(html.match(/>Confirm</g)).toHaveLength(1);
    expect(html).not.toContain('confirmed');
  });

  it('the Confirm button calls goalsConfirm with that goal\'s id', async () => {
    const goalsConfirm = vi.fn(async (_id: string): Promise<string | null> => null);
    expect(await confirmCall({ goalsConfirm }, 'a')).toBeNull();
    expect(goalsConfirm).toHaveBeenCalledWith('a');
    expect(await confirmCall({ goalsConfirm: async () => 'there is no goal note a.md' }, 'a')).toBe('there is no goal note a.md');
  });

  it('once confirmed: the row says confirmed and offers no button', () => {
    const { jobs, view } = rowsFixture(['a']);
    const [, a] = goalRowsOf(view);
    expect(a).toMatchObject({ state: 'confirmed', confirmable: false, confirmed: true });
    const html = draw(createElement(Goals, { panel: goalsPanelOf(view, jobs, '/g', '/g', null), openGoal: () => {} }));
    expect(html).toContain('confirmed');
    expect(html).not.toContain(ALL_MERGED_CONFIRM);
    expect(html).not.toContain('>Confirm<');
  });
});

describe('the empty Goals screen and note problems (check 4)', () => {
  const emptyPanel = (over: Partial<GoalsPanel> = {}): GoalsPanel => ({
    dir: 'C:\\Users\\me\\goals',
    defaultDir: 'C:\\Users\\me\\goals',
    note: null,
    rows: [],
    errors: [],
    unknownInIndex: [],
    details: {},
    serves: {},
    ...over,
  });

  it('says where the folder is and links to docs/goals.md', () => {
    const html = draw(createElement(Goals, { panel: emptyPanel(), openGoal: () => {} }));
    expect(html).toContain('No goals yet');
    expect(html).toContain('C:\\Users\\me\\goals');
    expect(html).toContain('docs/goals.md');
    expect(html).toContain('class="link"');
  });

  it('lists a note that does not read, an index id with no note, and a setting note', () => {
    const html = draw(
      createElement(Goals, { panel: emptyPanel({ errors: ['bad.md: no targets (each is <project>/<id>)'], unknownInIndex: ['ghost'], note: "settings.json's goalsDir must be an absolute folder path: using the default" }), openGoal: () => {} }),
    );
    expect(html).toContain('bad.md: no targets');
    expect(html).toContain('_index.md lists ghost, which has no note');
    expect(html).toContain('goalsDir must be an absolute folder path');
  });
});

// D1 merged <- D2 (offered, asks first) <- D3 (its job waits on a card); q/Q1 is a second project's job; q/D9 doesn't exist.
const routeFixture = () => {
  const projects = [
    projectOf('p', [planned('D1'), planned('D2', ['D1'], { questions: ['Which table?'] }), planned('D3', ['D2'])]),
    projectOf('q', [planned('Q1')]),
  ];
  const jobs = [jobFor('p', 'D1', merged), jobFor('p', 'D3', asking), jobFor('q', 'Q1')];
  const g = goal('g', 'Route', 'p/D3', 'q/Q1', 'q/D9');
  const route = routeOf(g, projects, jobs, none);
  const view = goalsOf(readOf([g], ['g']), projects, jobs, none);
  return { projects, jobs, route, view };
};

describe('the goal screen (check 5)', () => {
  it('lays D1 left of D2 left of D3, with the second project and the missing job in the first column', () => {
    const { jobs, route } = routeFixture();
    const { columns, chainLength } = routeLayoutOf(route, jobs);
    expect(columns.map((c) => c.map((b) => b.key))).toEqual([['p/D1', 'q/Q1', 'q/D9'], ['p/D2'], ['p/D3']]);
    expect(chainLength).toBe(2);
  });

  it('ticks the merged job, marks the longest unmerged chain (D2, D3 and not D1), and names the blockers', () => {
    const { jobs, route } = routeFixture();
    expect(longestChainKeys(route)).toEqual(['p/D3', 'p/D2']);
    const boxes = Object.fromEntries(routeLayoutOf(route, jobs).columns.flat().map((b) => [b.key, b]));
    expect(boxes['p/D1']).toMatchObject({ merged: true, onChain: false, blocker: null, missing: false });
    expect(boxes['p/D2']).toMatchObject({ merged: false, onChain: true, blocker: BLOCKER_ASKS, needs: ['D1'], jobId: null });
    expect(boxes['p/D3']).toMatchObject({ onChain: true, blocker: BLOCKER_CARD, needs: ['D2'] });
    expect(BLOCKER_ASKS).toBe('asks first');
    expect(BLOCKER_CARD).toBe('waiting on a card');
    expect(boxes['q/Q1']).toMatchObject({ onChain: false, merged: false });
  });

  it('draws a dependency that does not exist as missing: not dropped, not merged', () => {
    const { jobs, route } = routeFixture();
    const d9 = routeLayoutOf(route, jobs).columns.flat().find((b) => b.id === 'D9');
    expect(d9).toMatchObject({ missing: true, merged: false, onChain: false, jobId: null, title: 'D9' });
  });

  it('a box with a linked job opens it through open(jobId); one with none is not clickable', () => {
    const { jobs, route } = routeFixture();
    const boxes = routeLayoutOf(route, jobs).columns.flat();
    const open = vi.fn();
    const d3 = boxes.find((b) => b.id === 'D3');
    const d2 = boxes.find((b) => b.id === 'D2');
    if (!d3 || !d2) throw new Error('no box');
    expect(d3.jobId).toBe(jobs[1]?.id);
    boxAction(d3, open)?.();
    expect(open).toHaveBeenCalledWith(d3.jobId);
    expect(boxAction(d2, open)).toBeNull();
  });

  it('the markup holds the tick, "chain", both badges and "missing", and a button only for boxes with a job', () => {
    const { jobs, view } = routeFixture();
    const panel = goalsPanelOf(view, jobs, '/g', '/g', null);
    const detail = panel.details['g'];
    if (!detail) throw new Error('no detail');
    const html = draw(createElement(GoalScreen, { goal: detail, back: () => {}, open: () => {} }));
    expect(html).toContain('✓ D1');
    expect(html).toContain('chain-badge');
    expect(html).toContain('asks first');
    expect(html).toContain('waiting on a card');
    expect(html).toContain('missing: not in any project file');
    expect(html).toContain('Route is done');
    // Jobs of both projects.
    expect(html).toContain('p</span>');
    expect(html).toContain('q</span>');
    // D3 and Q1 have jobs; D1 (merged) has one too: three buttons. D2 and D9 have none.
    expect(html.match(/class="route-open"/g)).toHaveLength(3);
    expect(html.match(/class="route-static"/g)).toHaveLength(2);
    expect(html.match(/class="route-box [^"]*\bchain\b/g)).toHaveLength(2);
  });

  it('a cycle on the route still lays out', () => {
    const projects = [projectOf('p', [planned('X', ['Y']), planned('Y', ['X'])])];
    const route = routeOf(goal('c', 'Cycle', 'p/X'), projects, [], none);
    const { columns } = routeLayoutOf(route, []);
    expect(columns.flat().map((b) => b.id).sort()).toEqual(['X', 'Y']);
  });
});

describe('Serves (check 6)', () => {
  it('servesLine: "Serves: A, B", or null for none', () => {
    expect(servesLine(['A', 'B'])).toBe('Serves: A, B');
    expect(servesLine([])).toBeNull();
    expect(servesLine(undefined)).toBeNull();
  });

  const servesFixture = () => {
    const projects = [projectOf('p', [planned('X'), planned('Y')])];
    const onBoth = jobFor('p', 'X');
    const onNone = jobFor('p', 'Y');
    const noProject = { ...createJob({ id: 'job-free', request: 'Free text', kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main' }, T0) };
    const jobs = [onBoth, onNone, noProject];
    // Ranked: Pilot ready first, then Ship goals; both route through p/X.
    const view = goalsOf(readOf([goal('ship', 'Ship goals', 'p/X'), goal('pilot', 'Pilot ready', 'p/X')], ['pilot', 'ship']), projects, jobs, none);
    return { jobs, view, onBoth, onNone, noProject };
  };

  it('maps a job to the goals it serves, best rank first, and leaves out a job on no goal or with no project', () => {
    const { jobs, view, onBoth, onNone, noProject } = servesFixture();
    const { serves } = goalsPanelOf(view, jobs, '/g', '/g', null);
    expect(serves[onBoth.id]).toEqual(['Pilot ready', 'Ship goals']);
    expect(serves[onNone.id]).toBeUndefined();
    expect(serves[noProject.id]).toBeUndefined();
  });

  it('the card and the job screen show "Serves: A, B"; a job on no goal draws exactly as it did with no goals at all', () => {
    const { jobs, view, onBoth, onNone } = servesFixture();
    const panel = goalsPanelOf(view, jobs, '/g', '/g', null);
    const cardOf = (job: Job) => {
      const card = boardOf([job], Date.parse(T0)).columns.flatMap((c) => c.cards)[0];
      if (!card) throw new Error('no card');
      return card;
    };
    const withGoals = draw(createElement(JobCard, { card: cardOf(onBoth), state: { jobs, goals: panel }, open: () => {} }));
    expect(withGoals).toContain('card-serves');
    expect(withGoals).toContain('Serves: Pilot ready, Ship goals');
    const plain = (job: Job, goals?: GoalsPanel) => draw(createElement(JobCard, { card: cardOf(job), state: goals ? { jobs, goals } : { jobs }, open: () => {} }));
    expect(plain(onNone, panel)).toBe(plain(onNone));
    expect(plain(onNone, panel)).not.toContain('Serves');
    const screen = (serves?: string[]) =>
      draw(createElement(JobScreen, { job: onBoth, repos: [], version: 0, back: () => {}, ...(serves ? { serves } : {}) }));
    expect(screen(panel.serves[onBoth.id])).toContain('Serves: Pilot ready, Ship goals');
    expect(screen()).not.toContain('Serves');
    expect(screen([])).not.toContain('Serves');
  });
});

describe('the goals folder field (check 7, screen side)', () => {
  it('shows the folder in use and the default beside it', () => {
    const html = draw(createElement(GoalsDirField, { dir: 'C:\\vault\\Goals', defaultDir: 'C:\\data\\goals' }));
    expect(html).toContain('value="C:\\vault\\Goals"');
    expect(html).toContain('Default: <code>C:\\data\\goals</code>');
    expect(html).toContain('>Save<');
    expect(html).toContain('>Use the default<');
  });

  it("Save sends the box's text to goalsSetDir and hands back the refusal's reason", async () => {
    const goalsSetDir = vi.fn(async (_p: string): Promise<string | null> => 'no such folder');
    expect(await setDirCall({ goalsSetDir }, 'C:\\nowhere')).toBe('no such folder');
    expect(goalsSetDir).toHaveBeenCalledWith('C:\\nowhere');
    expect(await setDirCall({ goalsSetDir: async () => null }, '')).toBeNull();
    expect(await setDirCall({}, 'x')).toMatch(/can't change goals/);
  });
});

describe('Up next is unchanged (check 8)', () => {
  it('neither Up next file mentions goals; the reason is in docs/goals.md', () => {
    for (const file of ['src/core/upnext.ts', 'src/runner/upnext.ts']) expect(readFileSync(file, 'utf8'), file).not.toMatch(/goal/i);
    const docs = readFileSync('docs/goals.md', 'utf8');
    expect(docs).toMatch(/Up next/);
    expect(docs).toContain('busyKeys');
  });
});
