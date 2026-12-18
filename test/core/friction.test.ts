// The guardrail friction scorecard, pure (src/core/friction.ts): every figure from a fixture with hand-worked numbers.
//
// Fixture (all local noon times; "now" is 17 Dec 18:00):
//   Job A (repo "neuro"), 5 approvals: 3 cards answered `allowed` with waits of 10 s, 20 s and 90 s, and 2 `ran without
//   asking` rows (not cards). Job B (repo "other"): 1 card, `denied`, 30 s.
//   So A has 3 tool cards and B 1.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type CostRun, costView, ownCostsOf } from '../../src/core/cost.js';
import {
  type ApprovalRow,
  CARD_KINDS,
  CARD_VALUE_USD,
  type SafetyCheck,
  actionClassOf,
  approvalShares,
  avoidableCards,
  cardsByKind,
  checkCosts,
  checksVerdict,
  frictionCsv,
  frictionText,
  frictionView,
  normaliseSummary,
  waitsByKind,
} from '../../src/core/friction.js';
import { type Job, createJob } from '../../src/core/job.js';

const at = (day: number, h = 12, m = 0, s = 0): string => new Date(2026, 11, day, h, m, s).toISOString();
const NOW = new Date(2026, 11, 17, 18).getTime();
const job = (id: string, repoPath: string, over: Partial<Job> = {}): Job => ({ ...createJob({ id, request: `request of ${id}`, kind: 'build', repoPath, baseBranch: 'main' }, at(17)), ...over });

let n = 0;
/** An approval asked at 12:00:00 on the 17th and answered `wait` seconds later (null: not answered). */
function approval(jobId: string, summary: string, answer: string | null, wait = 10, tool = 'Bash'): ApprovalRow {
  n++;
  return { id: `a${n}`, jobId, step: 'build', tool, summary, askedAt: at(17, 12, 0, 0), answeredAt: answer === null ? null : at(17, 12, 0, wait), answer };
}
const ran = (jobId: string): ApprovalRow => approval(jobId, 'Bash: ls', 'ran without asking, because a read-only command');
const denied = (jobId: string): ApprovalRow => approval(jobId, 'Bash: rm x', 'denied without asking, because it deletes');

function check(over: Partial<SafetyCheck> = {}): SafetyCheck {
  n++;
  return { id: n, jobId: 'A', step: 'build', at: at(17, 12), actionClass: 'git status', verdict: 'allow-local', savedCard: true, inputTokens: 100, outputTokens: 20, cacheCreationTokens: null, cacheReadTokens: null, costUsd: 0.01, modelUsage: null, ...over };
}
const costRun = (id: number, jobId: string, step: string, costUsd: number | null, over: Partial<CostRun> = {}): CostRun => ({
  id, jobId, step, sessionId: `s${id}`, startedAt: at(17, 11), endedAt: at(17, 11, 5), outcome: 'finished', durationMs: 300_000, costUsd, model: 'sonnet', effort: 'high', modelUsed: null, ...over,
});

const A = job('A', 'C:/code/neuro');
const B = job('B', 'C:/code/other');

describe('action class (no path, argument or text)', () => {
  it('is the tool, and for Bash the command word and its first sub-command', () => {
    expect(actionClassOf('Bash', 'Bash: git push origin work-loop/job-1')).toBe('git push');
    expect(actionClassOf('Bash', 'Bash: npm test -- test/foo.test.ts')).toBe('npm test');
    expect(actionClassOf('Bash', 'Bash: npm run build')).toBe('npm run');
    expect(actionClassOf('Bash', 'Bash: WALL_REPORT=1 node scripts/x.mjs 3')).toBe('node');
    expect(actionClassOf('Bash', 'Bash: C:\\tools\\git.exe -C C:\\secret\\repo log')).toBe('git');
    expect(actionClassOf('Bash', 'Bash: ./node_modules/.bin/vitest run')).toBe('vitest run');
    expect(actionClassOf('Edit', 'Edit: C:/secret/file.ts')).toBe('Edit');
  });

  it('holds nothing but the class, even for a command that carries a token or a ticket', () => {
    const c = actionClassOf('Bash', 'Bash: curl -H "Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789" https://example.test/ND-123');
    expect(c).toBe('curl');
    expect(c).not.toMatch(/ghp_|ND-123|example/);
  });
});

describe('cards per job by kind (check 4)', () => {
  const approvals = [
    approval('A', 'Bash: npm test', 'allowed', 10),
    approval('A', 'Bash: npm test', 'allowed', 20),
    approval('A', 'Bash: git push', 'allowed', 90),
    ran('A'),
    denied('A'),
    approval('B', 'Bash: git push', 'denied', 30),
  ];
  it('counts tool approvals from the table, leaving out the rows that were not cards', () => {
    expect(cardsByKind([A], approvals.filter((a) => a.jobId === 'A'))['tool-approval']).toBe(3);
    expect(cardsByKind([B], approvals.filter((a) => a.jobId === 'B'))['tool-approval']).toBe(1);
  });

  it('shows the kinds nothing stores as null ("not recorded"), never 0', () => {
    const c = cardsByKind([A], approvals);
    for (const k of ['question', 'plan-gate', 'findings', 'pr-or-merge', 'held-restart'] as const) expect(c[k]).toBeNull();
    expect(CARD_KINDS).toHaveLength(7);
  });

  it('counts a size exception from sizeOverrides', () => {
    const sized = job('S', 'C:/code/neuro', { sizeOverrides: [{ at: at(17), by: 'you', after: 'build', breaches: [] }, { at: at(16), by: 'you', after: 'plan', breaches: [] }] });
    expect(cardsByKind([sized], [])['size-exception']).toBe(2);
    expect(cardsByKind([A], [])['size-exception']).toBe(0);
  });

  it('is in the scorecard per job', () => {
    const v = frictionView({ jobs: [A, B], approvals, runs: [costRun(1, 'A', 'build', 1), costRun(2, 'B', 'build', 1)], checks: [] }, 'all', NOW);
    expect(v.jobs.find((j) => j.jobId === 'A')?.cards['tool-approval']).toBe(3);
    expect(v.jobs.find((j) => j.jobId === 'B')?.cards['tool-approval']).toBe(1);
    expect(v.kinds.find((k) => k.kind === 'question')).toMatchObject({ recorded: false, count: null });
    expect(frictionText(v)).toContain('Question: not recorded');
  });
});

describe('the unchanged-approval share and median wait (check 5)', () => {
  it('4 answered cards, 3 plain yes and 1 not, is 75%', () => {
    const shares = approvalShares([approval('A', 'Bash: a', 'allowed'), approval('A', 'Bash: b', 'allowed'), approval('A', 'Bash: c', 'allowed'), approval('A', 'Bash: d', 'denied'), approval('A', 'Bash: e', null), ran('A')]);
    expect(shares).toEqual({ answered: 4, unchangedYes: 3, unchangedShare: 75 });
  });

  it('has no share with no answered card', () => {
    expect(approvalShares([approval('A', 'Bash: a', null)]).unchangedShare).toBeNull();
  });

  const tool = (w: ReturnType<typeof waitsByKind>) => w.find((x) => x.kind === 'tool-approval');
  it('waits of 10 s, 20 s and 90 s give a median of 20 s; an unanswered card is left out', () => {
    const w = waitsByKind([approval('A', 'Bash: a', 'allowed', 10), approval('A', 'Bash: b', 'allowed', 20), approval('A', 'Bash: c', 'allowed', 90), approval('A', 'Bash: d', null)]);
    expect(tool(w)).toMatchObject({ medianMs: 20_000, n: 3 });
  });

  it('an even count gives the mean of the two middle waits', () => {
    const w = waitsByKind([approval('A', 'Bash: a', 'allowed', 10), approval('A', 'Bash: b', 'allowed', 20), approval('A', 'Bash: c', 'denied', 30), approval('A', 'Bash: d', 'allowed', 90)]);
    expect(tool(w)).toMatchObject({ medianMs: 25_000, n: 4 });
  });

  it('a timeout is the app\'s answer, not a person\'s, so it does not count as a wait; the other kinds have no times', () => {
    const w = waitsByKind([approval('A', 'Bash: a', 'timed out', 1800), approval('A', 'Bash: b', 'allowed', 10)]);
    expect(tool(w)).toMatchObject({ medianMs: 10_000, n: 1 });
    expect(w.find((x) => x.kind === 'question')).toMatchObject({ recorded: false, medianMs: null });
  });
});

describe('avoidable cards (check 6)', () => {
  const same = (jobId: string, text: string, answer = 'allowed') => approval(jobId, `Bash: ${text}`, answer);

  it('lists the same normalised command approved unchanged 3 times in one repo, with a suggestion that names the repo', () => {
    const list = avoidableCards([same('A', 'node scripts/a.mjs 1'), same('A', 'node scripts/b.mjs 22'), same('A', 'node scripts/c.mjs 3')], [A]);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ repo: 'neuro', tool: 'Bash', command: 'node <path> <n>', count: 3 });
    expect(list[0]?.suggestion).toBe(`Suggested: add "${list[0]?.command}" to neuro's commands in repos.json (not applied)`);
  });

  it('differs only in a quoted string, a path or a number', () => {
    expect(normaliseSummary('git commit -m "first one" --author=x')).toBe('git commit -m <str> --author=x');
    expect(normaliseSummary("git log -n 5 'a b'")).toBe('git log -n <n> <str>');
    expect(normaliseSummary('npm test -- test/core/x.test.ts')).toBe('npm test -- <path>');
    expect(normaliseSummary('node x.mjs')).toBe('node <path>');
  });

  it('does not list one approved twice, and counts only the unchanged yes answers of a group with a no among them', () => {
    expect(avoidableCards([same('A', 'npm test'), same('A', 'npm test')], [A])).toEqual([]);
    const mixed = [same('A', 'npm test'), same('A', 'npm test'), same('A', 'npm test', 'denied'), same('A', 'npm test', 'timed out')];
    expect(avoidableCards(mixed, [A])).toEqual([]);
    const three = [...mixed, same('A', 'npm test')];
    expect(avoidableCards(three, [A])[0]?.count).toBe(3);
  });

  it('keeps repos apart, and sorts most frequent first', () => {
    const rows = [
      ...[1, 2, 3].map(() => same('A', 'npm test')),
      ...[1, 2, 3, 4, 5].map(() => same('A', 'git status')),
      ...[1, 2, 3].map(() => same('B', 'npm test')),
      same('A', 'npm test'),
    ];
    const list = avoidableCards(rows, [A, B]);
    expect(list.map((x) => [x.repo, x.command, x.count])).toEqual([
      ['neuro', 'git status', 5],
      ['neuro', 'npm test', 4],
      ['other', 'npm test', 3],
    ]);
  });

  it('never counts a card that ran without asking, and suggests only: running the scorecard writes no file', () => {
    expect(avoidableCards([ran('A'), ran('A'), ran('A')], [A])).toEqual([]);
    // A repos.json beside the run: the scorecard reads rows it is given, so the file is as it was.
    const dir = mkdtempSync(join(tmpdir(), 'friction-'));
    const file = join(dir, 'repos.json');
    writeFileSync(file, '{ "C:/code/neuro": { "commands": { "test": "npm test" } } }\n');
    const before = readFileSync(file, 'utf8');
    const view = frictionView({ jobs: [A], approvals: [same('A', 'npm test'), same('A', 'npm test'), same('A', 'npm test')], runs: [costRun(1, 'A', 'build', 1)], checks: [] }, 'all', NOW);
    expect(view.avoidable).toHaveLength(1);
    expect(readFileSync(file, 'utf8')).toBe(before);
    rmSync(dir, { recursive: true, force: true });
  });

  it('friction.ts contains no file write and no mention of writing repos.json: it only suggests', () => {
    const src = readFileSync('src/core/friction.ts', 'utf8');
    expect(src).not.toMatch(/writeFile|appendFile|renameSync|rmSync|from 'node:fs'|from "node:fs"/);
    // repos.json is named only in the suggestion's words.
    expect(src.match(/repos\.json/g)?.length ?? 0).toBeLessThanOrEqual(3);
    expect(src).not.toMatch(/saveRepo|setMirrors|addRule/);
  });
});

describe('the safety check totals (checks 7 and 8)', () => {
  // Runs' own costs: 2.00 + 3.00 = 5.00. Checks 0.01 + 0.02 + 0.03 (+ one with no cost) = 0.06 reported.
  const runs = [costRun(1, 'A', 'build', 2), costRun(2, 'A', 'review', 3)];
  const four = [
    check({ costUsd: 0.01 }),
    check({ costUsd: 0.02 }),
    check({ costUsd: 0.03 }),
    check({ costUsd: null, verdict: 'card', savedCard: false }),
  ];

  it('4 checks (0.01, 0.02, 0.03 and a null), 3 of which saved a card: count 4, total 0.06 flagged incomplete, 75% saved a card', () => {
    const c = checkCosts(four, runs);
    expect(c.count).toBe(4);
    expect(c.totalUsd).toBeCloseTo(0.06, 10);
    expect(c.incomplete).toBe(true);
    expect(c.costlessChecks).toBe(1);
    expect(c.savedCards).toBe(3);
    expect(c.savedShare).toBe(75);
    // 0.06 of (0.06 + 5.00) spend.
    expect(c.shareOfSpend).toBeCloseTo((0.06 / 5.06) * 100, 8);
  });

  it('a null cost is not summed as 0: with none reported there is no total', () => {
    const c = checkCosts([check({ costUsd: null })], runs);
    expect(c.totalUsd).toBeNull();
    expect(c.incomplete).toBe(true);
    expect(c.shareOfSpend).toBeNull();
  });

  it('counts the runs\' own costs, not a resumed session\'s running total', () => {
    const resumed = [costRun(1, 'A', 'plan', 2, { sessionId: 's' }), costRun(2, 'A', 'plan', 5, { sessionId: 's' })];
    // own = 2 + 3 = 5; checks 0.05.
    expect(checkCosts([check({ costUsd: 0.05 })], resumed, ownCostsOf(resumed)).shareOfSpend).toBeCloseTo((0.05 / 5.05) * 100, 8);
  });

  it('says plainly when the checks cost more than the cards they saved were worth, calling the value an estimate', () => {
    // 3 saved x 0.02 = 0.06 estimate; the checks cost 0.04 + 0.04 + 0.04 = 0.12.
    const dear = [0, 1, 2].map(() => check({ costUsd: 0.04 }));
    const c = checkCosts(dear, runs);
    expect(c.savedValueUsd).toBeCloseTo(3 * CARD_VALUE_USD, 10);
    expect(c.costsMoreThanSaved).toBe(true);
    const sentence = checksVerdict(c) ?? '';
    expect(sentence).toMatch(/cost more than the cards they saved/);
    expect(sentence).toMatch(/estimate/);
    expect(sentence).toMatch(/API-equivalent/);
    const v = frictionView({ jobs: [A], approvals: [], runs, checks: dear }, 'all', NOW);
    expect(frictionText(v)).toContain('cost more than the cards they saved');
  });

  it('leaves the sentence out when the checks cost less than the cards they saved', () => {
    const cheap = [0, 1, 2].map(() => check({ costUsd: 0.001 }));
    const c = checkCosts(cheap, runs);
    expect(c.costsMoreThanSaved).toBe(false);
    expect(checksVerdict(c)).toBeNull();
    const v = frictionView({ jobs: [A], approvals: [], runs, checks: cheap }, 'all', NOW);
    expect(frictionText(v)).not.toContain('cost more than the cards they saved');
    // A check that saved no card is cost with nothing to show for it.
    expect(checkCosts([check({ costUsd: 0.001, savedCard: false, verdict: 'card' })], runs).costsMoreThanSaved).toBe(true);
  });

  it('breaks the checks down by action class', () => {
    const c = checkCosts([check({ actionClass: 'git push' }), check({ actionClass: 'git push', savedCard: false, verdict: 'card' }), check({ actionClass: 'npm test' })], runs);
    expect(c.byClass).toEqual([{ actionClass: 'git push', checks: 2, saved: 1 }, { actionClass: 'npm test', checks: 1, saved: 1 }]);
  });
});

describe('the outputs and the period (checks 9 and 10)', () => {
  const approvals = [approval('A', 'Bash: npm test', 'allowed', 10), approval('A', 'Bash: npm test', 'timed out', 1800), approval('B', 'Bash: git push', 'denied', 30)];
  // A: build 2.00, review 1.00, fix 1.00 (rework 1.00 / 2.00 = 50%), build again after a finished build (send-back) 1.00.
  const runs = [
    costRun(1, 'A', 'build', 2),
    costRun(2, 'A', 'review', 1),
    costRun(3, 'A', 'fix', 1),
    costRun(4, 'A', 'build', 1),
    costRun(5, 'B', 'build', 1),
  ];
  const view = (period: 'today' | '7d' | '30d' | 'all' = 'all', jobId: string | null = null) =>
    frictionView({ jobs: [job('A', 'C:/code/neuro', { budgetHits: { cost: 2, retries: 1 } }), B], approvals, runs, checks: [check()] }, period, NOW, jobId);

  it('shows pauses, budget hits, send-backs, rework and findings rounds from stored fields, and the rest as not recorded', () => {
    const a = view().jobs.find((j) => j.jobId === 'A');
    expect(a).toMatchObject({ pauses: 1, budgetHits: 3, sendBacks: 1, reviewRoundsWithFindings: 1, reopenedAfterMerge: null });
    // Rework = fix 1.00 + the re-run build 1.00 over the first build 2.00 = 100%.
    expect(a?.reworkPercent).toBeCloseTo(100, 8);
    const text = frictionText(view());
    expect(text).toContain('reopened after merge not recorded');
    expect(text).toContain('API-equivalent');
  });

  it('CSV: a header and one row per job with the same figures; a kind nothing records says so', () => {
    const lines = frictionCsv(view()).split('\n');
    expect(lines[0]).toBe(
      'job_id,project,tool_approval_cards,question_cards,plan_gate_cards,findings_cards,pr_or_merge_cards,size_exception_cards,held_restart_cards,answered_cards,unchanged_yes_cards,unchanged_yes_percent,median_wait_ms,pauses,budget_hits,send_backs,rework_percent,review_rounds_with_findings,reopened_after_merge',
    );
    expect(lines).toHaveLength(3);
    const a = (lines.find((l) => l.startsWith('A,')) ?? '').split(',');
    expect(a.slice(2, 9)).toEqual(['2', 'not recorded', 'not recorded', 'not recorded', 'not recorded', '0', 'not recorded']);
    expect(a.slice(9, 12)).toEqual(['2', '1', '50']);
    expect(a[12]).toBe('10000');
    expect(a.slice(13, 16)).toEqual(['1', '3', '1']);
  });

  it('is one job\'s when given a job', () => {
    const v = view('all', 'B');
    expect(v.jobs.map((j) => j.jobId)).toEqual(['B']);
    expect(v.shares).toEqual({ answered: 1, unchangedYes: 0, unchangedShare: 0 });
    expect(v.checks.count).toBe(0);
  });

  it('filters by when a card was raised, a run started and a check ran', () => {
    const old = approval('A', 'Bash: old', 'allowed', 10);
    const oldRow: ApprovalRow = { ...old, askedAt: at(1), answeredAt: at(1, 12, 0, 10) };
    const v = frictionView({ jobs: [A], approvals: [oldRow, approval('A', 'Bash: new', 'allowed')], runs: [costRun(1, 'A', 'build', 1), costRun(2, 'A', 'fix', 1, { startedAt: at(1) })], checks: [check({ at: at(1) }), check()] }, '7d', NOW);
    expect(v.kinds.find((k) => k.kind === 'tool-approval')?.count).toBe(1);
    expect(v.checks.count).toBe(1);
    expect(v.jobs[0]?.reviewRoundsWithFindings).toBe(0);
    expect(frictionView({ jobs: [A], approvals: [oldRow], runs: [], checks: [] }, 'today', NOW).jobs).toEqual([]);
  });

  it('rides on the Cost screen\'s view data: the same runs give the same total spend as costView', () => {
    const v = view();
    expect(costView([], runs, 'all', NOW).summary.totalCostUsd).toBe(6);
    // The share of spend is against those runs' own costs: 0.01 / (0.01 + 6.00).
    expect(v.checks.shareOfSpend).toBeCloseTo((0.01 / 6.01) * 100, 8);
  });
});
