// The window's side of budgets (17 Dec 2026, rule D49: no setting without a screen): Options' rows and the checks before
// Save, the card's label, and the settings the file side reads and writes.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { waitItems, waitLabel } from '../../src/app/board.js';
import { budgetInputOf, budgetRowsOf } from '../../src/app/options.js';
import { type BudgetDefaults, DEFAULT_RAISE, LIMIT_KEYS } from '../../src/core/budget.js';
import { createJob } from '../../src/core/job.js';
import { transition } from '../../src/core/machine.js';
import { readBudgetSettings, saveBudgetSettings } from '../../src/runner/settings.js';
import { readProjects } from '../../src/runner/projects.js';
import { budgetOf } from '../../src/runner/repos.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'work-loop-budget-screens-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const NONE: BudgetDefaults = {
  enough: false,
  merged: 6,
  needs: 10,
  medians: { cost: null, retries: null, runMinutes: null, stepCost: null },
  over: { cost: null, retries: null, runMinutes: null, stepCost: null },
  limits: {},
  lines: {
    cost: 'no default: needs 10 merged jobs, have 6',
    retries: 'no default: needs 10 merged jobs, have 6',
    runMinutes: 'no default: needs 10 merged jobs, have 6',
    stepCost: 'no default: needs 10 merged jobs, have 6',
  },
} as unknown as BudgetDefaults;

describe("Options' Budgets (every limit has a control)", () => {
  it('has one row for each limit, with its unit, the built-in raise and where its default came from', () => {
    const rows = budgetRowsOf({ saved: null, note: null, defaults: NONE });
    expect(rows.map((r) => r.key)).toEqual([...LIMIT_KEYS]);
    expect(rows.map((r) => r.key)).toEqual(['cost', 'retries', 'runMinutes', 'stepCost']);
    for (const r of rows) {
      expect(r.limit).toBe('');
      expect(r.builtInRaise).toBe(DEFAULT_RAISE[r.key]);
      expect(r.defaultLine).toBe('no default: needs 10 merged jobs, have 6');
    }
  });

  it('shows the saved limits and raise-by amounts in their boxes', () => {
    const rows = budgetRowsOf({ saved: { cost: 5, retries: 4, raiseBy: { cost: 3 } }, note: null, defaults: NONE });
    expect(rows.find((r) => r.key === 'cost')).toMatchObject({ limit: '5', raiseBy: '3' });
    expect(rows.find((r) => r.key === 'retries')).toMatchObject({ limit: '4', raiseBy: '' });
    expect(rows.find((r) => r.key === 'runMinutes')).toMatchObject({ limit: '', raiseBy: '' });
  });

  it('turns the boxes into a budget, empty boxes into none (Reset), and refuses a bad value before anything is sent', () => {
    const boxes = (limit: Record<string, string>, raiseBy: Record<string, string> = {}) =>
      LIMIT_KEYS.map((key) => ({ key, limit: limit[key] ?? '', raiseBy: raiseBy[key] ?? '' }));
    expect(budgetInputOf(boxes({}))).toEqual({ budget: null });
    expect(budgetInputOf(boxes({ cost: '5', retries: '3' }, { cost: '2.5' }))).toEqual({ budget: { cost: 5, retries: 3, raiseBy: { cost: 2.5 } } });
    for (const bad of [{ cost: '-1' }, { cost: '0' }, { cost: 'lots' }, { retries: '2.5' }, { runMinutes: '-30' }]) {
      const out = budgetInputOf(boxes(bad));
      expect('error' in out, JSON.stringify(bad)).toBe(true);
    }
  });
});

describe('the card on the board', () => {
  it('says which limit was reached on the job card and in Waiting on you', () => {
    const at = '2026-12-17T09:00:00.000Z';
    const job = {
      ...createJob({ id: 'job-1', request: 'Add a greeting', kind: 'build', repoPath: 'C:/repo', baseBranch: 'main' }, at),
      waiting: {
        kind: 'budget' as const,
        limit: 'cost' as const,
        spent: 4.1,
        max: 4,
        raiseBy: 2,
        handoff: 'Steps run so far: understand, build.',
        held: { step: 'review' as const, session: { mode: 'new' as const }, message: null, answering: false },
      },
    };
    const [item] = waitItems(job);
    expect(item?.kind).toBe('budget');
    expect(item && waitLabel(item)).toBe('Waiting on you: budget reached (job cost $4.10 of $4.00)');
    expect(transition(job, { type: 'BudgetStop' }, at).rejected).toBeNull();
  });
});

describe("settings.json's budget", () => {
  it('reads none when there is no file or key, and the saved limits when there are', () => {
    expect(readBudgetSettings(dir)).toEqual({ budget: null, note: null });
    expect(saveBudgetSettings(dir, { cost: 5, raiseBy: { cost: 3 } })).toBeNull();
    expect(readBudgetSettings(dir)).toEqual({ budget: { cost: 5, raiseBy: { cost: 3 } }, note: null });
  });

  it('keeps every other key when it saves, and Reset removes only its own', () => {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ pauseAfterMinutes: 45, goalsDir: 'C:/goals' }));
    expect(saveBudgetSettings(dir, { retries: 3 })).toBeNull();
    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))).toEqual({ pauseAfterMinutes: 45, goalsDir: 'C:/goals', budget: { retries: 3 } });
    expect(saveBudgetSettings(dir, null)).toBeNull();
    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))).toEqual({ pauseAfterMinutes: 45, goalsDir: 'C:/goals' });
  });

  it('refuses an invalid value in one line, writing nothing', () => {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ pauseAfterMinutes: 45 }));
    for (const bad of [{ cost: -1 }, { cost: 'x' }, { retries: 1.5 }, { cost: 0 }, { nonsense: 1 }]) {
      const why = saveBudgetSettings(dir, bad);
      expect(why, JSON.stringify(bad)).toMatch(/budget/);
      expect(why).not.toContain('\n');
    }
    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))).toEqual({ pauseAfterMinutes: 45 });
  });

  it('ignores a bad saved value with a note, never half-applying it', () => {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ budget: { cost: -3, retries: 2 } }));
    const read = readBudgetSettings(dir);
    expect(read.budget).toBeNull();
    expect(read.note).toMatch(/budget/);
  });
});

describe("a project's and a repo's own budget (file settings, shown read-only in the window)", () => {
  const REPOS = [{ name: 'r1', path: 'C:/r1' }];
  const project = (extra: object) => ({ name: 'Test', goal: 'g', phases: [{ name: 'One', jobs: [{ id: 'A', request: 'Do A', repo: 'r1', doneWhen: 'done' }] }], ...extra });
  const write = (body: unknown): void => {
    mkdirSync(join(dir, 'projects'), { recursive: true });
    writeFileSync(join(dir, 'projects', 'test.json'), JSON.stringify(body));
  };

  it('reads a project budget onto the project', () => {
    write(project({ budget: { cost: 8, runMinutes: 90, raiseBy: { cost: 4 } } }));
    const read = readProjects(dir, REPOS);
    expect(read.errors).toEqual([]);
    expect(read.projects[0]?.budget).toEqual({ cost: 8, runMinutes: 90, raiseBy: { cost: 4 } });
  });

  it('refuses a project file with a bad budget, naming the field', () => {
    write(project({ budget: { cost: -2 } }));
    const read = readProjects(dir, REPOS);
    expect(read.projects).toEqual([]);
    expect(read.errors[0]?.reason).toMatch(/budget/);
    expect(read.errors[0]?.reason).toMatch(/cost/);
  });

  it('a project with no budget has none', () => {
    write(project({}));
    expect(readProjects(dir, REPOS).projects[0]?.budget).toBeUndefined();
  });

  it("reads a repo's budget, none for a repo without one, and the reason, naming the repo, for a bad one", () => {
    expect(budgetOf({}, 'neuro')).toEqual({ budget: null });
    expect(budgetOf({ budget: { stepCost: 1.5 } }, 'neuro')).toEqual({ budget: { stepCost: 1.5 } });
    const bad = budgetOf({ budget: { retries: 0 } }, 'neuro');
    expect('error' in bad && bad.error).toMatch(/neuro/);
    expect('error' in bad && bad.error).toMatch(/retries/);
  });
});
