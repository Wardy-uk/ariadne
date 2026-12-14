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
import { FULL_FIELDS, ROW_FIELDS, SavedSearches, findByQuery, findWorkItems, readByKeys } from '../../src/runner/workitems.js';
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
