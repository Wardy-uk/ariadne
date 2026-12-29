// From Jira's reads through a fake twg (done-when checks 4, 9 and 10): each way of finding runs one read-only query
// with the row fields, a bad key never reaches twg, the account hold reads nothing, and a project's kept search offers
// only its new matches on the project row without changing the file or adding a job.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectLineOf } from '../../src/app/projectLine.js';
import { FEEDBACK_SEARCH } from '../../src/core/project.js';
import type { Exec, ExecResult } from '../../src/runner/exec.js';
import { Projects } from '../../src/runner/projects.js';
import {
  FULL_FIELDS,
  LIST_FIELDS,
  ROW_FIELDS,
  SavedSearches,
  TriageChoices,
  findAllWorkItems,
  findByQuery,
  findForTriage,
  findWorkItems,
  readByKeys,
  readTriageChoices,
} from '../../src/runner/workitems.js';
import { Store } from '../../src/store/store.js';

const issue = (key: string, over: object = {}) => ({
  key,
  summary: `Summary of ${key}`,
  status: { name: 'To Do' },
  priority: { name: 'Major' },
  parent: { key: 'ND-600', fields: { summary: 'Feedback epic', issuetype: { name: 'Epic' } } },
  issuelinks: [{ type: { inward: 'is blocked by', outward: 'blocks' }, outwardIssue: { key: 'ND-610', fields: { summary: 'API', status: { name: 'Done' } } } }],
  ...over,
});

/** A fake twg: records each argv, answers a query with `keys` and a get with one full item. */
function fakeTwg(keys: string[] = ['ND-1', 'ND-2']) {
  const calls: string[][] = [];
  const exec: Exec = async (file, args): Promise<ExecResult> => {
    expect(file).toBe('twg');
    calls.push(args);
    if (args[2] === 'query') return { code: 0, stdout: JSON.stringify({ data: { issues: keys.map((k) => issue(k)) } }), stderr: '' };
    if (args[2] === 'get') {
      const key = args[3] ?? '';
      const full = { key, summary: `Summary of ${key}`, priority: { name: 'Minor' }, description: 'Steps to see it', customfield_10600: 'It works' };
      return { code: 0, stdout: JSON.stringify({ data: [full] }), stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  return { exec, calls };
}

/** The JQL a query call ran. */
const jqlOf = (args: string[] | undefined): string | undefined => args?.[args.indexOf('--jql') + 1];

describe('From Jira lists work items (check 4)', () => {
  it('by keys: key in (…), with the row fields, parent and links', async () => {
    const { exec, calls } = fakeTwg();
    const found = await findByQuery(exec, { keys: 'nd-1, ND-2' }, null);
    expect(jqlOf(calls[0])).toBe('key in (ND-1, ND-2)');
    expect(calls[0]).toEqual(['jira', 'workitem', 'query', '--jql', 'key in (ND-1, ND-2)', '--fields', ROW_FIELDS, '--limit', '50', '-o', 'json', '--output-summary', 'none']);
    expect(ROW_FIELDS).not.toContain('description');
    if (!('rows' in found)) throw new Error(found.why);
    expect(found.rows[0]).toEqual({
      key: 'ND-1',
      summary: 'Summary of ND-1',
      status: 'To Do',
      priority: 'Major',
      parent: { key: 'ND-600', summary: 'Feedback epic', type: 'Epic' },
      links: [{ type: 'blocks', key: 'ND-610', summary: 'API', status: 'Done' }],
    });
  });

  it('by the saved search Feedback for me, and by a typed JQL as written', async () => {
    const { exec, calls } = fakeTwg();
    await findByQuery(exec, { feedback: true }, null);
    await findByQuery(exec, { jql: 'project = ND AND labels = "x"' }, null);
    expect(jqlOf(calls[0])).toBe(FEEDBACK_SEARCH.jql);
    expect(jqlOf(calls[1])).toBe('project = ND AND labels = "x"');
  });

  it('refuses a non-key before twg is called', async () => {
    const { exec, calls } = fakeTwg();
    expect(await findByQuery(exec, { keys: 'ND-1 foo' }, null)).toEqual({ why: "'foo' isn't a work item key, like ND-123" });
    expect(await readByKeys(exec, ['ND-1', 'rm -rf'], null)).toEqual({ why: "'rm' isn't a work item key, like ND-123" });
    expect(calls).toEqual([]);
  });

  it('reads each ticked item once in full, with its description and acceptance criteria', async () => {
    const { exec, calls } = fakeTwg();
    const read = await readByKeys(exec, ['ND-1', 'ND-2'], null);
    expect(calls.map((c) => c.slice(0, 6))).toEqual([
      ['jira', 'workitem', 'get', 'ND-1', '--fields', FULL_FIELDS],
      ['jira', 'workitem', 'get', 'ND-2', '--fields', FULL_FIELDS],
    ]);
    expect(read).toEqual({
      items: [
        { key: 'ND-1', summary: 'Summary of ND-1', priority: 'Minor', description: 'Steps to see it', acceptance: 'It works' },
        { key: 'ND-2', summary: 'Summary of ND-2', priority: 'Minor', description: 'Steps to see it', acceptance: 'It works' },
      ],
    });
  });

  it("says twg's error when a read fails", async () => {
    const exec: Exec = async () => ({ code: 1, stdout: '', stderr: 'JQL is wrong' });
    expect(await findByQuery(exec, { jql: 'nonsense' }, null)).toEqual({ why: expect.stringContaining('JQL is wrong') });
  });

  it('never runs a twg command but query and get', async () => {
    const { exec, calls } = fakeTwg();
    await findByQuery(exec, { feedback: true }, null);
    await findWorkItems(exec, 'key = ND-1');
    await readByKeys(exec, ['ND-1'], null);
    expect(calls.map((c) => c.slice(0, 3).join(' '))).toEqual(['jira workitem query', 'jira workitem query', 'jira workitem get']);
  });
});

describe('the Jira account hold (check 10)', () => {
  const HOLD = "twg's account isn't confirmed yet: confirm it on Setup";

  it('reads nothing for a list or a read, and says why', async () => {
    const { exec, calls } = fakeTwg();
    expect(await findByQuery(exec, { feedback: true }, HOLD)).toEqual({ why: HOLD });
    expect(await readByKeys(exec, ['ND-1'], HOLD)).toEqual({ why: HOLD });
    expect(calls).toEqual([]);
  });

  it('a saved search reads nothing while it holds, and reads once it lifts', async () => {
    const { exec, calls } = fakeTwg();
    let hold: string | null = HOLD;
    const searches = new SavedSearches({
      exec,
      projects: () => [{ name: 'P', phases: [], search: FEEDBACK_SEARCH }],
      onChange: () => {},
      accountHold: () => hold,
    });
    await searches.refresh();
    expect(calls).toEqual([]);
    expect(searches.view().accountHold).toBe(HOLD);
    expect(searches.heldOnAccount()).toBe(true);
    hold = null;
    await searches.refresh();
    expect(calls).toHaveLength(1);
    expect(searches.heldOnAccount()).toBe(false);
  });
});

describe("a project's saved search (check 9)", () => {
  let dir: string;
  let store: Store;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'work-loop-searches-'));
    store = new Store(join(dir, 'jobs.sqlite'));
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('offers only matches not already in a project, as "2 new feedback items", and changes no file and adds no job', async () => {
    mkdirSync(join(dir, 'projects'));
    const projectFile = join(dir, 'projects', 'p.json');
    writeFileSync(
      projectFile,
      JSON.stringify({
        name: 'P',
        goal: 'g',
        search: FEEDBACK_SEARCH,
        phases: [{ name: 'One', jobs: [{ id: 'J1', request: 'r', repo: 'r1', dependsOn: [], doneWhen: 'd', ticket: 'ND-2' }] }],
      }),
    );
    const before = readFileSync(projectFile, 'utf8');
    let adds = 0;
    const projects = new Projects({
      dataDir: dir,
      store,
      add: async () => {
        adds++;
        throw new Error('never');
      },
      repos: () => [{ name: 'r1', path: 'C:/r/r1' }],
    });
    const { exec, calls } = fakeTwg(['ND-1', 'ND-2', 'ND-3']);
    const searches = new SavedSearches({ exec, projects: () => projects.views().projects, onChange: () => {} });
    await searches.refresh();

    expect(jqlOf(calls[0])).toBe(FEEDBACK_SEARCH.jql);
    expect(searches.newFor('P')).toEqual(['ND-1', 'ND-3']);
    const view = projects.view('P');
    if (!view) throw new Error('no project');
    const line = projectLineOf(view, [], searches.view().projects.P);
    expect(line.newItems).toEqual({ label: '2 new feedback items', keys: ['ND-1', 'ND-3'] });

    expect(readFileSync(projectFile, 'utf8')).toBe(before);
    expect(store.allJobs()).toEqual([]);
    expect(adds).toBe(0);
  });

  it('drops an item from the count once Nick adds it, with no new read', async () => {
    const holder = { name: 'P', phases: [{ jobs: [] as { id: string; ticket?: string }[] }], search: FEEDBACK_SEARCH };
    const { exec, calls } = fakeTwg(['ND-1', 'ND-3']);
    const searches = new SavedSearches({ exec, projects: () => [holder], onChange: () => {} });
    await searches.refresh();
    expect(searches.newFor('P')).toEqual(['ND-1', 'ND-3']);
    holder.phases[0]?.jobs.push({ id: 'J1', ticket: 'ND-1' });
    expect(searches.newFor('P')).toEqual(['ND-3']);
    expect(calls).toHaveLength(1);
  });

  it('a JQL kept under its own name says "1 new item from <name>"; none shows nothing', async () => {
    const { exec } = fakeTwg(['ND-5']);
    const searches = new SavedSearches({ exec, projects: () => [{ name: 'P', phases: [], search: { name: 'Bugs', jql: 'labels = bug' } }], onChange: () => {} });
    await searches.refresh();
    const view = { name: 'P', goal: 'g', file: 'p.json', keepGoing: false, phases: [] };
    expect(projectLineOf(view, [], searches.view().projects.P).newItems).toEqual({ label: '1 new item from Bugs', keys: ['ND-5'] });
    expect(projectLineOf(view, [], undefined).newItems).toBeNull();
    expect(projectLineOf(view, [], { name: 'Bugs', keys: [] }).newItems).toBeNull();
  });

  it('a project without a kept search is never read', async () => {
    const { exec, calls } = fakeTwg();
    const searches = new SavedSearches({ exec, projects: () => [{ name: 'P', phases: [] }], onChange: () => {} });
    await searches.refresh();
    expect(calls).toEqual([]);
    expect(searches.view().projects).toEqual({});
  });

  it('opening a project screen reads again only when the last read is a minute old', async () => {
    const { exec, calls } = fakeTwg();
    let now = Date.parse('2026-12-13T10:00:00Z');
    const searches = new SavedSearches({ exec, projects: () => [{ name: 'P', phases: [], search: FEEDBACK_SEARCH }], onChange: () => {}, now: () => new Date(now) });
    await searches.refresh(60_000);
    await searches.refresh(60_000);
    expect(calls).toHaveLength(1);
    now += 61_000;
    await searches.refresh(60_000);
    expect(calls).toHaveLength(2);
  });
});

// ---- A triage run's lists (checks 4 to 7)

const listed = (n: number, from = 1) =>
  Array.from({ length: n }, (_, i) => ({ key: `ND-${from + i}`, summary: `Summary ${from + i}`, created: '2026-01-01T00:00:00.000+0000', status: { name: 'To Do' } }));

/** A fake twg paging a list: `pages` are the issues of each page; the cursor of page n is `c<n+1>`; the last says no next page. */
function pagedTwg(pages: object[][]) {
  const calls: string[][] = [];
  const exec: Exec = async (file, args): Promise<ExecResult> => {
    expect(file).toBe('twg');
    calls.push(args);
    const after = args.includes('--after') ? args[args.indexOf('--after') + 1] : undefined;
    const n = after === undefined ? 0 : Number((after as string).slice(1)) - 1;
    const more = n + 1 < pages.length;
    return { code: 0, stdout: JSON.stringify({ data: { issues: pages[n] ?? [] }, pageInfo: { hasNextPage: more, nextCursor: more ? `c${n + 2}` : null } }), stderr: '' };
  };
  return { exec, calls };
}

describe('findAllWorkItems pages through a list (checks 4 and 5)', () => {
  it('returns all 237 rows in order over three calls, passing each cursor, naming its fields and never a description', async () => {
    const { exec, calls } = pagedTwg([listed(100, 1), listed(100, 101), listed(37, 201)]);
    const got = await findAllWorkItems(exec, 'project = ND ORDER BY created ASC');
    expect(got.truncated).toBe(false);
    expect(got.rows).toHaveLength(237);
    expect(got.rows.map((r) => r.key)).toEqual(Array.from({ length: 237 }, (_, i) => `ND-${i + 1}`));
    expect(got.rows[0]).toEqual({ key: 'ND-1', summary: 'Summary 1', status: 'To Do', created: '2026-01-01T00:00:00.000+0000' });
    expect(calls).toHaveLength(3);
    expect(calls[0]).not.toContain('--after');
    expect(calls[1]?.[calls[1].indexOf('--after') + 1]).toBe('c2');
    expect(calls[2]?.[calls[2].indexOf('--after') + 1]).toBe('c3');
    for (const a of calls) {
      expect(a.slice(0, 3)).toEqual(['jira', 'workitem', 'query']);
      expect(a[a.indexOf('--fields') + 1]).toBe('summary,status,created');
      expect(a[a.indexOf('--first') + 1]).toBe('100');
      expect(a.join(' ')).not.toContain('description');
    }
    expect(LIST_FIELDS).toBe('summary,status,created');
  });

  it('reads the next page cursor from data.pageInfo too, and a list of one page is one call', async () => {
    const calls: string[][] = [];
    const exec: Exec = async (_f, args) => {
      calls.push(args);
      return { code: 0, stdout: JSON.stringify({ data: { issues: listed(3), pageInfo: { hasNextPage: false } } }), stderr: '' };
    };
    expect((await findAllWorkItems(exec, 'x')).rows).toHaveLength(3);
    expect(calls).toHaveLength(1);
  });

  it('with a twg that always says there is more, stops at the cap, says so, and makes a bounded number of calls', async () => {
    const calls: string[][] = [];
    let n = 0;
    const exec: Exec = async (_f, args) => {
      calls.push(args);
      n++;
      return { code: 0, stdout: JSON.stringify({ data: { issues: listed(100, n * 100) }, pageInfo: { hasNextPage: true, nextCursor: `c${n}` } }), stderr: '' };
    };
    const got = await findAllWorkItems(exec, 'x');
    expect(got.rows).toHaveLength(1000);
    expect(got.truncated).toBe(true);
    expect(calls).toHaveLength(10);
    n = 0;
    calls.length = 0;
    const small = await findAllWorkItems(exec, 'x', { max: 250 });
    expect(small.rows).toHaveLength(250);
    expect(small.truncated).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it('is not truncated when the list is exactly the cap, and stops on an empty page or a missing cursor', async () => {
    const exact = await findAllWorkItems(pagedTwg([listed(100), listed(100, 101)]).exec, 'x', { max: 200 });
    expect(exact).toMatchObject({ truncated: false });
    expect(exact.rows).toHaveLength(200);
    const empty: Exec = async () => ({ code: 0, stdout: JSON.stringify({ data: { issues: [] }, pageInfo: { hasNextPage: true, nextCursor: 'c9' } }), stderr: '' });
    expect(await findAllWorkItems(empty, 'x')).toEqual({ rows: [], truncated: false });
    const noCursor: Exec = async () => ({ code: 0, stdout: JSON.stringify({ data: { issues: listed(5) }, pageInfo: { hasNextPage: true } }), stderr: '' });
    expect(await findAllWorkItems(noCursor, 'x')).toMatchObject({ truncated: true });
  });

  it('throws what twg said when it fails', async () => {
    const exec: Exec = async () => ({ code: 1, stdout: '', stderr: 'twg: 502 from Jira' });
    await expect(findAllWorkItems(exec, 'x')).rejects.toThrow(/502 from Jira/);
  });
});

describe('findForTriage (check 6)', () => {
  it('builds the JQL, reads every page and returns rows and truncated', async () => {
    const { exec, calls } = pagedTwg([listed(100), listed(5, 101)]);
    const got = await findForTriage(exec, { source: 'mine', projects: ['ND'] }, null);
    expect(got).toMatchObject({ truncated: false });
    expect('rows' in got && got.rows).toHaveLength(105);
    expect(jqlOf(calls[0])).toBe('project = ND AND assignee = currentUser() AND statusCategory != Done ORDER BY created ASC');
  });

  it('gives the account hold as its why and reads nothing', async () => {
    const { exec, calls } = pagedTwg([listed(1)]);
    expect(await findForTriage(exec, { source: 'mine', projects: ['ND'] }, 'twg is signed in as someone else')).toEqual({ why: 'twg is signed in as someone else' });
    expect(calls).toEqual([]);
  });

  it('gives a refused search and a twg failure as a why', async () => {
    const { exec, calls } = pagedTwg([listed(1)]);
    expect(await findForTriage(exec, { source: 'filter', projects: ['ND'] }, null)).toEqual({ why: 'Choose a chapter.' });
    expect(calls).toEqual([]);
    const failing: Exec = async () => ({ code: 1, stdout: '', stderr: 'twg: 502 from Jira' });
    const got = await findForTriage(failing, { source: 'mine', projects: ['NT'] }, null);
    expect(got).toMatchObject({ why: expect.stringContaining('502 from Jira') });
  });
});

/** A fake twg for the choices: ND's Task has Chapter; NT's types are queried and the first with Current Tier answers. */
function choicesTwg(opts: { ndValues?: string[]; ntTypes?: { name: string; subtask?: boolean }[]; ntFields?: Record<string, string[] | undefined> } = {}) {
  const calls: string[][] = [];
  const exec: Exec = async (_file, args): Promise<ExecResult> => {
    calls.push(args);
    const meta = (fields: object[]) => ({ code: 0, stdout: JSON.stringify({ data: { fields } }), stderr: '' });
    if (args.slice(0, 4).join(' ') === 'jira workitem types query') {
      return { code: 0, stdout: JSON.stringify({ data: opts.ntTypes ?? [{ name: '[System] Service request' }, { name: 'Support' }] }), stderr: '' };
    }
    if (args.slice(0, 4).join(' ') === 'jira workitem field create-metadata') {
      const space = args[args.indexOf('--space') + 1];
      const type = args[args.indexOf('--type') + 1] as string;
      if (space === 'ND') return meta([{ id: 'customfield_10600', allowedValues: [] }, { id: 'customfield_15392', name: 'Chapter', allowedValues: (opts.ndValues ?? ['Chapter X', 'Chapter Y']).map((value) => ({ value, id: value })) }]);
      const values = (opts.ntFields ?? { Support: ['Gold', 'Silver', 'Bronze'] })[type];
      return values === undefined ? meta([{ id: 'customfield_1', allowedValues: [] }]) : meta([{ id: 'customfield_12981', name: 'Current Tier', allowedValues: values.map((value) => ({ value })) }]);
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  return { exec, calls };
}

describe('the Chapter and Current Tier choices come from Jira (check 7)', () => {
  it('returns the values exactly as Jira lists them, in order', async () => {
    const { exec, calls } = choicesTwg({ ndValues: ['Zed', 'Alpha', 'Mid'], ntFields: { Support: ['Third', 'First', 'Second'] } });
    expect(await readTriageChoices(exec)).toEqual({ chapters: ['Zed', 'Alpha', 'Mid'], tiers: ['Third', 'First', 'Second'] });
    // ND's Task for Chapter; NT's own types listed, the "[System]" one skipped, then the type that has the field.
    expect(calls.map((a) => a.slice(0, 4).join(' ') + ' ' + (a.includes('--space') ? a[a.indexOf('--space') + 1] + '/' + a[a.indexOf('--type') + 1] : ''))).toEqual([
      'jira workitem field create-metadata ND/Task',
      'jira workitem types query ',
      'jira workitem field create-metadata NT/Support',
    ]);
  });

  it('picks the NT type that has the field, skipping subtasks and types that lack it', async () => {
    const { exec, calls } = choicesTwg({ ntTypes: [{ name: 'Sub', subtask: true }, { name: 'Bug' }, { name: 'Incident' }], ntFields: { Bug: undefined, Incident: ['T1', 'T2'] } });
    expect((await readTriageChoices(exec)).tiers).toEqual(['T1', 'T2']);
    expect(calls.filter((a) => a.includes('create-metadata') && a.includes('NT')).map((a) => a[a.indexOf('--type') + 1])).toEqual(['Bug', 'Incident']);
  });

  it('names the field when it is on no type', async () => {
    await expect(readTriageChoices(choicesTwg({ ntFields: { Support: undefined } }).exec)).rejects.toThrow(/Current Tier \(customfield_12981\)/);
    const noChapter: Exec = async () => ({ code: 0, stdout: JSON.stringify({ data: { fields: [] } }), stderr: '' });
    await expect(readTriageChoices(noChapter)).rejects.toThrow(/Chapter \(customfield_15392\)/);
  });

  it('TriageChoices reads once and keeps it, reads again after a failure, and reads nothing under the hold', async () => {
    const { exec, calls } = choicesTwg();
    const choices = new TriageChoices(exec);
    expect(await choices.get('held: confirm twg')).toEqual({ why: 'held: confirm twg' });
    expect(calls).toEqual([]);
    expect(await choices.get(null)).toMatchObject({ chapters: ['Chapter X', 'Chapter Y'] });
    const reads = calls.length;
    await choices.get(null);
    expect(calls).toHaveLength(reads);
    let broken = true;
    const flaky: Exec = async (f, a, o) => (broken ? { code: 1, stdout: '', stderr: 'twg is down' } : exec(f, a, o));
    const again = new TriageChoices(flaky);
    expect(await again.get(null)).toMatchObject({ why: expect.stringContaining('twg is down') });
    broken = false;
    expect(await again.get(null)).toMatchObject({ tiers: ['Gold', 'Silver', 'Bronze'] });
  });

  it('no Chapter or Tier value is written in the code that offers them', () => {
    const files = ['src/core/triagerun.ts', 'src/runner/triagerun.ts', 'src/runner/workitems.ts', 'src/app/triageRunView.ts', 'src/app/renderer/TriageRun.tsx'];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/Chapter [A-Z]\b/);
      expect(text, f).not.toMatch(/Tier [0-9]|Chapter C \(DevOps\)|Gold|Silver/);
    }
  });
});
