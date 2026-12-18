import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type Goal,
  type GoalsRead,
  frontmatterOf,
  goalRankOf,
  goalsLines,
  goalsOf,
  parseGoalNote,
  parseIndex,
  rankedGoals,
  routeOf,
  servesOf,
  withList,
} from '../../src/core/goals.js';
import { type Job, createJob } from '../../src/core/job.js';
import { type ResolvedPlanned, type ResolvedProject, toAutoStart } from '../../src/core/project.js';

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
/** A job for a planned job, as the runner adds it, then moved on by `over`. */
function jobFor(project: string, id: string, over: Partial<Job> = {}): Job {
  n++;
  return { ...createJob({ id: `job-${n}`, request: `Do ${id}`, kind: 'build', repoPath: 'C:/r/r1', baseBranch: 'main', project: { project, plannedId: id } }, T0), ...over };
}
const merged: Partial<Job> = { stage: 'done', closed: null, prUrl: 'https://x/pr/1' };
const asking: Partial<Job> = { waiting: { kind: 'question', text: 'which one?' } };

const goal = (id: string, ...targets: string[]): Goal => ({
  id,
  name: id,
  doneWhen: '',
  targets: targets.map((t) => ({ project: t.split('/')[0] ?? '', id: t.split('/')[1] ?? '' })),
});
const keys = (route: { project: string; id: string }[]): string[] => route.map((r) => `${r.project}/${r.id}`).sort();

const NOTE = ['---', 'name: Agent report', 'done-when: I can see how many agents the team runs each day', 'targets: [agents/AG3, neuro/N7]', '---', 'Free text.'].join('\n');

describe('reading a goal note (check 1)', () => {
  it('reads name, done-when and targets (an inline list or a block list); the id is the file name', () => {
    const parsed = parseGoalNote('agent-report.md', NOTE);
    expect(parsed).toEqual({
      goal: {
        id: 'agent-report',
        name: 'Agent report',
        doneWhen: 'I can see how many agents the team runs each day',
        targets: [
          { project: 'agents', id: 'AG3' },
          { project: 'neuro', id: 'N7' },
        ],
      },
    });
    const block = parseGoalNote('b.md', '---\r\nname: "Quoted: name"\r\ntargets:\r\n  - agents/AG3\r\n  - \'neuro/N7\'\r\n---\r\n');
    expect(block).toEqual({
      goal: { id: 'b', name: 'Quoted: name', doneWhen: '', targets: [{ project: 'agents', id: 'AG3' }, { project: 'neuro', id: 'N7' }] },
    });
  });

  it('refuses a note with no name, no targets, a bad target, or a jobs or route key, naming the file', () => {
    const note = (...lines: string[]) => ['---', ...lines, '---'].join('\n');
    const cases: [string, string][] = [
      ['no name', note('targets: [a/b]')],
      ['no targets', note('name: X')],
      ['no targets', note('name: X', 'targets: []')],
      ["target \"AG3\" isn't <project>/<id>", note('name: X', 'targets: [AG3]')],
      ["target \"/AG3\" isn't <project>/<id>", note('name: X', 'targets: [/AG3]')],
      ['a goal holds no jobs: remove "jobs:"', note('name: X', 'targets: [a/b]', 'jobs: [a/c]')],
      ['a goal holds no jobs: remove "route:"', note('name: X', 'targets: [a/b]', 'route:', '  - a/c')],
      ['no frontmatter', 'just text'],
    ];
    for (const [why, text] of cases) {
      const out = parseGoalNote('bad.md', text);
      expect('error' in out && out.error).toContain(`bad.md: ${why}`);
    }
  });

  it('splits a target at the first slash only', () => {
    const out = parseGoalNote('g.md', '---\nname: X\ntargets: [proj/D1/part]\n---');
    expect('goal' in out && out.goal.targets).toEqual([{ project: 'proj', id: 'D1/part' }]);
  });
});

describe('reading the ranking (check 2)', () => {
  const goals = ['a', 'b', 'c'].map((id) => goal(id, 'p/1'));
  it('orders by the index, unlisted goals last by id, and reports an id with no note', () => {
    const { ranked, unknownInIndex } = rankedGoals(goals, parseIndex('---\norder: [c, ghost, a]\n---\n'));
    expect(ranked.map((g) => g.id)).toEqual(['c', 'a', 'b']);
    expect(unknownInIndex).toEqual(['ghost']);
  });

  it('reads order and confirmed as block lists, and no index as empty', () => {
    expect(parseIndex('---\norder:\n  - c\n  - a\nconfirmed:\n  - a\n---\n')).toEqual({ order: ['c', 'a'], confirmed: ['a'] });
    expect(parseIndex('')).toEqual({ order: [], confirmed: [] });
    expect(rankedGoals(goals, parseIndex('')).ranked.map((g) => g.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('the route (checks 3 to 5)', () => {
  const ariadne = projectOf('ariadne', [planned('T1'), planned('AG2', ['T1']), planned('AG3', ['AG2']), planned('OTHER')]);
  const neuro = projectOf('neuro', [planned('N1'), planned('N2', ['N1'])]);
  const projects = [ariadne, neuro];

  it('follows dependsOn from targets in two projects: exactly those five jobs, each with its state', () => {
    const jobs = [jobFor('ariadne', 'T1', merged), jobFor('neuro', 'N1')];
    const route = routeOf(goal('g', 'ariadne/AG3', 'neuro/N2'), projects, jobs, none);
    expect(keys(route)).toEqual(['ariadne/AG2', 'ariadne/AG3', 'ariadne/T1', 'neuro/N1', 'neuro/N2']);
    const state = Object.fromEntries(route.map((r) => [`${r.project}/${r.id}`, r.state]));
    expect(state).toEqual({
      'ariadne/T1': 'merged',
      'ariadne/AG2': 'offered',
      'ariadne/AG3': 'waiting',
      'neuro/N1': 'running',
      'neuro/N2': 'waiting',
    });
  });

  it('counts a wait on an add-repo step, as dependenciesOf does', () => {
    const p = projectOf('ariadne', [
      planned('AR', [], { kind: 'add-repo', repo: 'new', repoPath: null }),
      planned('X', [], { repo: 'new', repoPath: null }),
    ]);
    expect(keys(routeOf(goal('g', 'ariadne/X'), [p], [], none))).toEqual(['ariadne/AR', 'ariadne/X']);
  });

  it('is cycle-safe: A and B depend on each other, each appears once, and longest is finite', () => {
    const p = projectOf('c', [planned('A', ['B']), planned('B', ['A'])]);
    const route = routeOf(goal('g', 'c/A'), [p], [], none);
    expect(keys(route)).toEqual(['c/A', 'c/B']);
    const view = goalsOf({ goals: [goal('g', 'c/A')], errors: [], index: { order: [], confirmed: [] } }, [p], [], none);
    expect(Number.isFinite(view.summaries[0]?.longest)).toBe(true);
    expect(view.summaries[0]?.longest).toBeGreaterThan(0);
  });

  it('shows a missing project, target and dependency as missing, counted in total and never merged', () => {
    const p = projectOf('ariadne', [planned('T1', ['GONE'], { problem: 'unknown dependency GONE' })]);
    const view = goalsOf(
      { goals: [goal('g', 'ariadne/T1', 'ariadne/NOPE', 'nowhere/X')], errors: [], index: { order: [], confirmed: [] } },
      [p],
      [],
      none,
    );
    const s = view.summaries[0]!;
    expect(s.missing.map((m) => `${m.project}/${m.id}`).sort()).toEqual(['ariadne/GONE', 'ariadne/NOPE', 'nowhere/X']);
    expect(s.total).toBe(4);
    expect(s.merged).toBe(0);
    expect(s.state).toBe('open');
  });

  it('a missing node never lets the goal reach all-merged', () => {
    const p = projectOf('ariadne', [planned('T1', [], { done: 'by hand' })]);
    const read: GoalsRead = { goals: [goal('g', 'ariadne/T1', 'ariadne/NOPE')], errors: [], index: { order: [], confirmed: [] } };
    expect(goalsOf(read, [p], [], none).summaries[0]?.state).toBe('open');
  });
});

describe('progress, next, waiting and longest chain (checks 6 to 9)', () => {
  const summaryOf = (projects: ResolvedProject[], jobs: Job[], ...targets: string[]) =>
    goalsOf({ goals: [goal('g', ...targets)], errors: [], index: { order: [], confirmed: [] } }, projects, jobs, none).summaries[0]!;

  it('counts merged jobs and jobs done outside the project; a Won\'t that has not merged stays in the total', () => {
    const p = projectOf('p', [planned('A'), planned('B', ['A']), planned('C', [], { done: 'by hand' }), planned('D', ['B', 'C']), planned('W', [], { moscow: 'wont' })]);
    const s = summaryOf([p], [jobFor('p', 'A', merged)], 'p/D', 'p/W');
    expect(s.total).toBe(5);
    expect(s.merged).toBe(2);
  });

  it('next is the first offered job on the route in working order, never a Won\'t; none offered is null', () => {
    const a = projectOf('a', [planned('S1', [], { moscow: 'should' }), planned('M1', [], { moscow: 'must' }), planned('W1', [], { moscow: 'wont' }), planned('OFF')]);
    const b = projectOf('b', [planned('B1')]);
    // Projects in the order given, then Must before Should; OFF is not on the route.
    expect(summaryOf([a, b], [], 'b/B1', 'a/S1', 'a/M1', 'a/W1').next).toEqual({ project: 'a', id: 'M1' });
    expect(summaryOf([b, a], [], 'b/B1', 'a/S1').next).toEqual({ project: 'b', id: 'B1' });
    expect(summaryOf([a], [], 'a/W1').next).toBeNull();
    expect(summaryOf([a], [jobFor('a', 'S1')], 'a/S1').next).toBeNull();
  });

  it('counts what waits on Nick once each: a linked card or question, an asks-first offered job; not a dependency wait or an off-route job', () => {
    const p = projectOf('p', [
      planned('A'),
      planned('Q', [], { questions: ['Which database?'] }),
      planned('B', ['A']),
      planned('C'),
      planned('OFFROUTE', [], { questions: ['Not mine'] }),
    ]);
    const jobs = [
      jobFor('p', 'A', asking), // a question wait on a linked job
      jobFor('p', 'C', { approvals: [{ id: 1, command: 'x' } as never, { id: 2, command: 'y' } as never] }), // two cards: still one
      jobFor('p', 'OFFROUTE', asking),
    ];
    const s = summaryOf([p], jobs, 'p/B', 'p/Q', 'p/C');
    expect(s.waiting).toBe(3); // A, Q (asks first), C; B waits on A, not on Nick
  });

  it('the longest unfinished chain: C <- B <- A with A merged is 2; all merged is 0', () => {
    const p = projectOf('p', [planned('A'), planned('B', ['A']), planned('C', ['B'])]);
    expect(summaryOf([p], [jobFor('p', 'A', merged)], 'p/C').longest).toBe(2);
    expect(summaryOf([p], [], 'p/C').longest).toBe(3);
    expect(summaryOf([p], ['A', 'B', 'C'].map((id) => jobFor('p', id, merged)), 'p/C').longest).toBe(0);
  });
});

describe('All merged: confirm? (check 10)', () => {
  const p = projectOf('p', [planned('A'), planned('B', ['A'])]);
  const read = (confirmed: string[]): GoalsRead => ({ goals: [goal('g', 'p/B')], errors: [], index: { order: ['g'], confirmed } });
  const allMerged = ['A', 'B'].map((id) => jobFor('p', id, merged));

  it('stays open and asks for confirmation until Nick confirms, and the line says so', () => {
    const asks = goalsOf(read([]), [p], allMerged, none);
    expect(asks.summaries[0]?.state).toBe('all-merged');
    expect(goalsLines(asks, 'dir')).toContain('2 of 2 merged · next none · 0 waiting on you · longest chain 0 · All merged: confirm?');
    const done = goalsOf(read(['g']), [p], allMerged, none);
    expect(done.summaries[0]?.state).toBe('confirmed');
    expect(goalsLines(done, 'dir')).toMatch(/longest chain 0 · confirmed$/);
  });

  it('never shows it while any job is unmerged', () => {
    const view = goalsOf(read([]), [p], [jobFor('p', 'A', merged)], none);
    expect(view.summaries[0]?.state).toBe('open');
    expect(goalsLines(view, 'dir')).not.toContain('confirm?');
  });
});

describe('two goals, one job (check 11)', () => {
  it('a job on the routes of goals ranked 1 and 3 takes rank 1 (index 0) and serves both, in rank order; a job on none ranks last', () => {
    const p = projectOf('p', [planned('SHARED'), planned('ONLY2'), planned('ONLY3'), planned('NONE')]);
    const goals = [goal('one', 'p/SHARED'), goal('two', 'p/ONLY2'), goal('three', 'p/SHARED', 'p/ONLY3')];
    const ranked = rankedGoals(goals, { order: ['one', 'two', 'three'], confirmed: [] }).ranked;
    const routes = ranked.map((g) => routeOf(g, [p], [], none));
    const rank = goalRankOf(ranked, routes);
    expect(rank('p', 'SHARED')).toBe(0);
    expect(rank('p', 'ONLY2')).toBe(1);
    expect(rank('p', 'ONLY3')).toBe(2);
    expect(rank('p', 'NONE')).toBe(3);
    expect(servesOf(ranked, routes, 'p', 'SHARED')).toEqual(['one', 'three']);
    expect(servesOf(ranked, routes, 'p', 'NONE')).toEqual([]);
    // Re-ranked, three first: the same job now ranks by three.
    const flipped = rankedGoals(goals, { order: ['three', 'two', 'one'], confirmed: [] }).ranked;
    expect(servesOf(flipped, flipped.map((g) => routeOf(g, [p], [], none)), 'p', 'SHARED')).toEqual(['three', 'one']);
  });
});

describe('keep going follows goal rank (check 12)', () => {
  const picked = (list: { project: ResolvedProject; planned: ResolvedPlanned }[]) => list.map((x) => `${x.project.name}/${x.planned.id}`);
  const on = () => true;

  it('the better-ranked goal takes a contested repo, whatever the project order', () => {
    const a = projectOf('a', [planned('A1')]);
    const b = projectOf('b', [planned('B1')]);
    expect(picked(toAutoStart([a, b], [], none, on, []))).toEqual(['a/A1']); // today's order, no goals
    const rank = (project: string, id: string) => (project === 'b' && id === 'B1' ? 0 : 1);
    expect(picked(toAutoStart([a, b], [], none, on, [], new Set(), rank))).toEqual(['b/B1']);
  });

  it('within one goal rank the band decides (Must before Should), then list position; the bands are strict, so a goal job in a lower band waits for a Must', () => {
    const p = projectOf('p', [planned('S', [], { moscow: 'should' }), planned('M', [], { moscow: 'must' }), planned('S2', [], { moscow: 'should' }), planned('G', [], { moscow: 'could' })]);
    const equal = () => 0;
    expect(picked(toAutoStart([p], [], none, on, [], new Set(), equal))).toEqual(['p/M']);
    const onGoal = (_project: string, id: string) => (id === 'G' ? 0 : 1);
    // The goal puts the Could G first, but the Must M is waiting for the repo G would take: M starts, G does not.
    expect(picked(toAutoStart([p], [], none, on, [], new Set(), onGoal))).toEqual(['p/M']);
    // Several repos: every job is picked, in goal order.
    const many = projectOf('p', [planned('X', [], { repoPath: 'C:/r/x' }), planned('Y', [], { repoPath: 'C:/r/y' }), planned('Z', [], { repoPath: 'C:/r/z' })]);
    const byId = (_p: string, id: string) => ({ X: 2, Y: 0, Z: 1 })[id as 'X'];
    expect(picked(toAutoStart([many], [], none, on, [], new Set(), byId))).toEqual(['p/Y', 'p/Z', 'p/X']);
  });

  it('without goalRank the result is as before', () => {
    const a = projectOf('a', [planned('A1'), planned('A2', [], { repoPath: 'C:/r/r2' })]);
    expect(picked(toAutoStart([a], [], none, on, []))).toEqual(['a/A1', 'a/A2']);
  });
});

describe('ctl goals text (check 14)', () => {
  it('one line per goal in rank order, a missing line under it, and a note per problem', () => {
    const p = projectOf('p', [planned('A'), planned('B', ['A'])]);
    const read: GoalsRead = {
      goals: [goal('x', 'p/B'), goal('y', 'p/GONE')],
      errors: ['bad.md: no name'],
      index: { order: ['y', 'ghost', 'x'], confirmed: [] },
    };
    const text = goalsLines(goalsOf(read, [p], [jobFor('p', 'A', merged)], none), '/goals');
    expect(text.split('\n')).toEqual([
      '1. y · 0 of 1 merged · next none · 0 waiting on you · longest chain 1',
      '   missing: p/GONE',
      '2. x · 1 of 2 merged · next p/B · 0 waiting on you · longest chain 1',
      '_index.md lists ghost, which has no note',
      'bad.md: no name',
    ]);
  });

  it('says so when there are no goals', () => {
    expect(goalsLines(goalsOf({ goals: [], errors: [], index: { order: [], confirmed: [] } }, [], [], none), '/goals')).toBe('no goals (put notes in /goals)');
  });
});

describe('writing the index list (check 13, the pure half)', () => {
  const INDEX = '---\ntitle: Goals\norder:\n  - a\n  - b\nnotes: keep me\n---\n\nBody text.\n';

  it('replaces only the order list, keeping every other line', () => {
    expect(withList(INDEX, 'order', ['b', 'a', 'c'])).toBe('---\ntitle: Goals\norder:\n  - b\n  - a\n  - c\nnotes: keep me\n---\n\nBody text.\n');
  });

  it('replaces an inline list, adds a missing key before the closing ---, and makes a frontmatter when there is none', () => {
    expect(withList('---\norder: [a, b]\n---\n', 'order', ['b'])).toBe('---\norder:\n  - b\n---\n');
    expect(withList(INDEX, 'confirmed', ['a'])).toBe('---\ntitle: Goals\norder:\n  - a\n  - b\nnotes: keep me\nconfirmed:\n  - a\n---\n\nBody text.\n');
    expect(withList('Just text\n', 'order', ['a'])).toBe('---\norder:\n  - a\n---\nJust text\n');
    expect(withList('', 'order', [])).toBe('---\norder: []\n---\n');
  });

  it('keeps CRLF line endings, and an unchanged list gives the same text back', () => {
    expect(withList('---\r\norder:\r\n  - a\r\n---\r\n', 'order', ['b'])).toBe('---\r\norder:\r\n  - b\r\n---\r\n');
    expect(withList(INDEX, 'order', ['a', 'b'])).toBe(INDEX);
  });

  it('refuses a frontmatter that never closes', () => {
    expect(() => withList('---\norder: [a]\n', 'order', ['b'])).toThrow(/never closes/);
  });
});

describe('the docs (check 17)', () => {
  const docs = readFileSync('docs/goals.md', 'utf8');
  const blocks = [...docs.matchAll(/```[a-z]*\r?\n([\s\S]*?)```/g)].map((m) => m[1] ?? '');
  const notes = blocks.filter((b) => b.trimStart().startsWith('---') && b.includes('targets'));

  it('shows both worked examples, and each parses as a goal note holding only name, done-when and targets', () => {
    const goals = notes.map((text, i) => {
      const out = parseGoalNote(`example-${i}.md`, text);
      expect('goal' in out, 'error' in out ? out.error : '').toBe(true);
      expect(Object.keys(frontmatterOf(text) ?? {}).sort()).toEqual(['done-when', 'name', 'targets']);
      return 'goal' in out ? out.goal : null;
    });
    expect(goals.map((g) => g?.name)).toEqual(expect.arrayContaining(['Agent report', 'Control ARIADNE from NEURO']));
    const agents = goals.find((g) => g?.name === 'Agent report');
    // The route is not in the note: only the end of it is named.
    expect(agents?.targets).toHaveLength(1);
    for (const id of ['T1', 'add-nova', 'C0', 'C2', 'C3', 'C5', 'AG1', 'AG2']) expect(notes.join('\n')).not.toContain(id);
    const neuro = goals.find((g) => g?.name === 'Control ARIADNE from NEURO');
    expect(new Set(neuro?.targets.map((t) => t.project)).size).toBeGreaterThan(1);
    expect(neuro?.doneWhen).toContain('add, start, pause, answer and merge any ARIADNE job from NEURO');
  });

  it('shows the index note, and says ctl can start a planned job but has no pause yet', () => {
    const index = blocks.find((b) => b.includes('order:'));
    expect(parseIndex(index ?? '').order.length).toBeGreaterThan(0);
    expect(docs).toContain('`ctl start <project> <item>`');
    expect(docs).toContain('**no pause**');
    expect(docs).not.toContain('no verb to start a planned job');
  });

  it('the agent report example finds its nine-job route from dependsOn, not from the note', () => {
    const ids = ['T1', 'add-nova', 'C0', 'C2', 'C3', 'C5', 'AG1', 'AG2', 'AG3'];
    // A chain, each job needing the one before it, as a test stand-in for the real plan.
    const p = projectOf('agents', ids.map((id, i) => planned(id, i === 0 ? [] : [ids[i - 1] ?? ''])));
    const first = notes.map((t) => parseGoalNote('x.md', t)).find((o) => 'goal' in o && o.goal.name === 'Agent report');
    const g = first && 'goal' in first ? first.goal : null;
    expect(g).not.toBeNull();
    const route = routeOf({ ...g!, targets: [{ project: 'agents', id: 'AG3' }] }, [p], [], none);
    expect(keys(route)).toEqual(ids.map((id) => `agents/${id}`).sort());
  });
});
