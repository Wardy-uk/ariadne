// MR7 in the machine: one PR per repo of a job across repos, each recorded on its own repo; per-repo merge reads, check-pr, Bring up to
// date and Leave it as it was (events carry a repo, null meaning the primary); the plan refused for an order that puts the repo that
// restarts ARIADNE before another. And "a single-repo job behaves and reads exactly as before" for every path this part touches.

import { describe, expect, it } from 'vitest';
import { type Job, type PrMerge, createJob, hasOpenPr, waitsOnYou } from '../../src/core/job.js';
import { type Effect, type JobEvent, type StepCheck, transition } from '../../src/core/machine.js';
import { MERGE_ALL_LATER, mergeBlock } from '../../src/core/merge.js';
import { type OrderRepo, baseOf, emptyRepoPr, prOf, prTitleEnding, repoConflictsOf, restartOrderProblem, siblingNote, withExtraPr } from '../../src/core/multirepo.js';

const T0 = '2026-12-23T09:00:00.000Z';
const T1 = '2026-12-23T09:05:00.000Z';
const A = 'https://github.com/example/alpha/pull/11';
const B = 'https://dev.azure.com/example/proj/_git/beta/pullrequest/42';
const C = 'https://tfs.example.test/DefaultCollection/proj/_git/gamma/pullrequestcreate?sourceRef=work-loop%2Fj&targetRef=main';

const read = (over: Partial<PrMerge> = {}): PrMerge => ({ state: 'mergeable', files: [], at: T0, ...over });
const base = (): Job => createJob({ id: 'job-1', request: 'Change the contract', kind: 'build', repoPath: 'C:/alpha', baseBranch: 'main' }, T0);

/** A three-repo job (alpha primary, beta after alpha, gamma after beta), at the open-pr gate. */
function atGate(): Job {
  return {
    ...base(),
    stage: 'pr',
    waiting: { kind: 'open-pr' },
    extras: [
      { name: 'beta', repoPath: 'C:/beta', baseBranch: 'dev', prRemote: 'origin', after: 'alpha' },
      { name: 'gamma', repoPath: 'C:/gamma', baseBranch: 'main', prRemote: 'origin', after: 'beta' },
    ],
  };
}
/** The same job with all three PRs open, each read mergeable. */
function atPrs(): Job {
  let job: Job = { ...atGate(), waiting: null, prUrl: A, prOpenedAt: T0, prMerge: read() };
  job = withExtraPr(job, 'beta', { url: B, openedAt: T0, merge: read() });
  return withExtraPr(job, 'gamma', { url: C, openedAt: T0, merge: read() });
}

function drive(job: Job, ...events: JobEvent[]): { job: Job; effects: Effect[] } {
  let effects: Effect[] = [];
  for (const event of events) {
    const t = transition(job, event, T1);
    expect(t.rejected, `${event.type} was rejected`).toBeNull();
    job = t.job;
    effects = t.effects;
  }
  return { job, effects };
}
const rejected = (job: Job, event: JobEvent): string | null => transition(job, event, T1).rejected;
const ended = (step: 'open-pr' | 'check-pr' | 'update' | 'leave-update' | 'plan', check: StepCheck): JobEvent => ({ type: 'StepEnded', step, outcome: { kind: 'finished', check } });

describe('open-pr for a job across repos', () => {
  it('records each repo PR on its own repo as it is made, and ends only once every repo has one', () => {
    let { job } = drive(atGate(), { type: 'OpenPrApproved' });
    expect(job.step).toBe('open-pr');
    ({ job } = drive(job, { type: 'RepoPrOpened', repo: null, prUrl: A }));
    expect(job.prUrl).toBe(A);
    expect(prOf(job, 'beta').url).toBeNull();
    // Ending before every repo has one is a stop naming the repo missing.
    const early = transition(job, ended('open-pr', { prUrl: A }), T1);
    expect(early.job.stopped?.reason).toContain('beta');
    ({ job } = drive(job, { type: 'RepoPrOpened', repo: 'beta', prUrl: B }, { type: 'RepoPrOpened', repo: 'gamma', prUrl: C, prDraft: { title: 'T (3 of 3: gamma)', body: 'B', why: 'TFS refused (403)' } }));
    const done = drive(job, ended('open-pr', { prUrl: A }));
    expect(done.job).toMatchObject({ stage: 'pr', step: null, prUrl: A });
    expect(prOf(done.job, 'beta')).toMatchObject({ url: B, prDraft: null });
    expect(prOf(done.job, 'gamma')).toMatchObject({ url: C, prDraft: { why: 'TFS refused (403)' } });
    // Only the draft is per repo: the primary's own prDraft field is not set by gamma's.
    expect(done.job.prDraft ?? null).toBeNull();
    expect(done.effects.find((e) => e.type === 'Notify')).toMatchObject({ text: `Change the contract: branches pushed: 3 PRs to make or open, see the card: ${A}, ${B}, ${C}` });
  });

  it('refuses a RepoPrOpened with no open-pr step, or for a repo the job does not have', () => {
    expect(rejected(atGate(), { type: 'RepoPrOpened', repo: null, prUrl: A })).toBe('no PR is being opened');
    const opening = drive(atGate(), { type: 'OpenPrApproved' }).job;
    expect(rejected(opening, { type: 'RepoPrOpened', repo: 'delta', prUrl: A })).toBe('the job has no repo delta');
  });

  it('check-pr starts the PRs when nothing is pushed or open anywhere, and else shows what each repo has', () => {
    const checking = { ...atGate(), waiting: null, step: 'check-pr' as const, running: true };
    const none = drive(checking, ended('check-pr', { branchPushed: false, prUrl: null, repoChecks: [{ repo: 'beta', branchPushed: false, prUrl: null }, { repo: 'gamma', branchPushed: false, prUrl: null }] }));
    expect(none.job.step).toBe('open-pr');
    expect(none.effects).toContainEqual({ type: 'OpenPr', pushBranch: true, openFindings: 0 });
    const some = drive(checking, ended('check-pr', { branchPushed: true, prUrl: A, repoChecks: [{ repo: 'beta', branchPushed: true, prUrl: null }, { repo: 'gamma', branchPushed: false, prUrl: null }] }));
    expect(some.job.waiting).toEqual({ kind: 'pr-found', prUrl: A, branchPushed: true, repos: [{ repo: 'beta', branchPushed: true, prUrl: null }, { repo: 'gamma', branchPushed: false, prUrl: null }] });
  });

  it('carrying on with every PR found records each on its repo; with one missing it opens the missing ones, without a push', () => {
    const found = (b: string | null, g: string | null): Job => ({
      ...atGate(),
      waiting: { kind: 'pr-found', prUrl: A, branchPushed: true, repos: [{ repo: 'beta', branchPushed: true, prUrl: b }, { repo: 'gamma', branchPushed: true, prUrl: g }] },
    });
    const all = drive(found(B, C), { type: 'PrFoundDecision', choice: 'carry-on' });
    expect(all.job).toMatchObject({ stage: 'pr', waiting: null, prUrl: A });
    expect([prOf(all.job, 'beta').url, prOf(all.job, 'gamma').url]).toEqual([B, C]);
    const missing = drive(found(B, null), { type: 'PrFoundDecision', choice: 'carry-on' });
    expect(missing.job.step).toBe('open-pr');
    expect(missing.effects).toContainEqual({ type: 'OpenPr', pushBranch: false, openFindings: 0 });
  });
});

describe('the plan refuses an order that puts the repo that restarts ARIADNE before another', () => {
  const repos = (restarting: string | null, ...order: [string, string | null][]): OrderRepo[] => order.map(([name, after]) => ({ name, after, restarts: name === restarting }));

  it('is refused when it is not last, naming it and the order', () => {
    const order: [string, string | null][] = [['alpha', null], ['beta', 'alpha'], ['gamma', 'beta']];
    expect(restartOrderProblem(repos('alpha', ...order))).toContain("alpha's deploy restarts ARIADNE, so it must merge last, but the order is alpha, then beta, then gamma");
    expect(restartOrderProblem(repos('beta', ...order))).toContain("beta's deploy restarts ARIADNE");
    expect(restartOrderProblem(repos('gamma', ...order))).toBeNull();
    expect(restartOrderProblem(repos(null, ...order))).toBeNull();
  });

  it('judges the order as the owner fixed it with after, not the list position', () => {
    // alpha is listed first but merges after beta: so alpha restarting is fine.
    expect(restartOrderProblem(repos('alpha', ['alpha', 'beta'], ['beta', null]))).toBeNull();
    expect(restartOrderProblem(repos('beta', ['alpha', 'beta'], ['beta', null]))).toContain("beta's deploy restarts ARIADNE");
    // A loop is its own refusal; one repo can never be wrong.
    expect(restartOrderProblem(repos(null, ['alpha', 'beta'], ['beta', 'alpha']))).toContain('has a loop');
    expect(restartOrderProblem(repos('alpha', ['alpha', null]))).toBeNull();
  });

  it("stops the plan step with the runner's finding, so no plan is offered for approval", () => {
    const planning: Job = { ...atGate(), stage: 'plan', waiting: null, step: 'plan', running: true };
    const why = 'alpha\'s deploy restarts ARIADNE, so it must merge last';
    const t = transition(planning, ended('plan', { planExists: true, orderProblem: why }), T1);
    expect(t.job.stopped?.reason).toContain(why);
    expect(t.job.waiting).toBeNull();
    const fine = transition(planning, ended('plan', { planExists: true, orderProblem: null }), T1);
    expect(fine.job.waiting).toEqual({ kind: 'approve-plan' });
  });
});

describe('a conflict in one repo', () => {
  it('shows on that repo only, and Bring up to date runs for it with its own trunk', () => {
    let job = atPrs();
    job = drive(job, { type: 'PrMergeRead', state: 'conflicts', files: ['src/b.ts'], pr: 'open', checks: null, repo: 'beta' }).job;
    expect(job.prMerge?.state).toBe('mergeable'); // the primary's own read is untouched
    expect(prOf(job, 'beta').merge).toMatchObject({ state: 'conflicts', files: ['src/b.ts'] });
    expect(prOf(job, 'gamma').merge?.state).toBe('mergeable');
    expect(repoConflictsOf(job, 'alpha')).toEqual([{ repo: 'beta', extra: 'beta', trunk: 'dev', files: ['src/b.ts'] }]);

    // Bring up to date: refused for a repo that doesn't conflict, runs for the one that does, against that repo's trunk.
    expect(rejected(job, { type: 'BringUpToDate' })).toBe("the PR doesn't conflict with main, by the last read");
    expect(rejected(job, { type: 'BringUpToDate', repo: 'gamma' })).toBe("the PR of gamma doesn't conflict with main, by the last read");
    expect(rejected(job, { type: 'BringUpToDate', repo: 'delta' })).toBe('the job has no repo delta');
    const started = transition(job, { type: 'BringUpToDate', repo: 'beta' }, T1);
    expect(started.rejected).toBeNull();
    expect(started.job).toMatchObject({ stage: 'building', step: 'update', updateRepo: 'beta' });
    expect(started.effects.find((e) => e.type === 'RunStep')).toMatchObject({ step: 'update', message: expect.stringContaining('conflicts with dev') });
    expect(baseOf(started.job, 'beta')).toBe('dev');
    expect(hasOpenPr(started.job)).toBe(true);

    // It ends back at the PR with beta's read cleared and read again for beta, and the primary's read kept.
    const back = drive(started.job, ended('update', { mergeDone: true, pushed: true }));
    expect(back.job).toMatchObject({ stage: 'pr', step: null });
    expect('updateRepo' in back.job).toBe(false);
    expect(prOf(back.job, 'beta').merge).toBeNull();
    expect(back.job.prMerge?.state).toBe('mergeable');
    expect(back.effects).toContainEqual({ type: 'ReadPrMerge', repo: 'beta' });
    expect(back.effects.find((e) => e.type === 'Notify')).toMatchObject({ text: 'Change the contract: beta brought up to date with dev and pushed' });
    // A read for beta after it lands as mergeable.
    expect(prOf(drive(back.job, { type: 'PrMergeRead', state: 'mergeable', files: [], repo: 'beta' }).job, 'beta').merge?.state).toBe('mergeable');
  });

  it('Leave it as it was ends with the same repo read again, and an update that stops keeps the repo it was for', () => {
    const conflicting = withExtraPr(atPrs(), 'beta', { merge: read({ state: 'conflicts', files: ['x'] }) });
    const running = drive(conflicting, { type: 'BringUpToDate', repo: 'beta' }).job;
    const stopped = transition(running, { type: 'StepEnded', step: 'update', outcome: { kind: 'failed', reason: 'boom' } }, T1).job;
    expect(stopped.stopped).not.toBeNull();
    expect(stopped.updateRepo).toBe('beta');
    const leaving = drive(stopped, { type: 'LeaveUpdate' });
    expect(leaving.effects).toContainEqual({ type: 'AbortMerge' });
    const left = drive(leaving.job, ended('leave-update', {}));
    expect(left.job).toMatchObject({ stage: 'pr', step: null });
    expect('updateRepo' in left.job).toBe(false);
    expect(left.effects).toContainEqual({ type: 'ReadPrMerge', repo: 'beta' });
    expect(left.effects.find((e) => e.type === 'Notify')).toMatchObject({ text: 'Change the contract: beta left as it was: the merge with dev is undone in its worktree, and nothing was pushed' });
  });

  it('a read of one repo needs that repo PR open with no step on the job', () => {
    const noPr: Job = { ...atPrs(), extras: (atPrs().extras ?? []).map((x) => (x.name === 'beta' ? { ...x, pr: emptyRepoPr() } : x)) };
    expect(rejected(noPr, { type: 'PrMergeRead', state: 'mergeable', files: [], repo: 'beta' })).toBe('no PR of beta is open with no step on it');
    expect(rejected({ ...atPrs(), step: 'update' }, { type: 'PrMergeRead', state: 'mergeable', files: [], repo: 'beta' })).toBe('no PR of beta is open with no step on it');
    // An unknown after a conflict keeps the conflict, for an extra as for the primary.
    const kept = withExtraPr(atPrs(), 'beta', { merge: read({ state: 'conflicts', files: ['q'] }) });
    expect(prOf(drive(kept, { type: 'PrMergeRead', state: 'unknown', files: [], repo: 'beta' }).job, 'beta').merge).toMatchObject({ state: 'conflicts', files: ['q'] });
  });

  it('no merge is offered for a job across repos until the chain exists, and waiting on you is unchanged', () => {
    expect(mergeBlock(atPrs())).toBe(MERGE_ALL_LATER);
    expect(rejected(atPrs(), { type: 'MergePr' })).toBe(MERGE_ALL_LATER);
    expect(waitsOnYou(atPrs())).toBe(false);
  });
});

describe('the words of a repo PR', () => {
  it('ends the title "(n of m: <repo>)" and names the siblings in words with no link', () => {
    expect(prTitleEnding(2, 3, 'beta')).toBe('(2 of 3: beta)');
    expect(siblingNote(['alpha', 'beta', 'gamma'], 1)).toBe(
      'This is PR 2 of 3 for one piece of work across 3 repos. They merge in this order: alpha, then beta, then gamma. alpha must merge before this one. gamma merges after it.',
    );
    expect(siblingNote(['alpha', 'beta'], 0)).toBe('This is PR 1 of 2 for one piece of work across 2 repos. They merge in this order: alpha, then beta. beta merges after it.');
  });
});

describe('a single-repo job behaves and reads exactly as before, on every path this part touches', () => {
  const single = (over: Partial<Job> = {}): Job => ({ ...base(), stage: 'pr', ...over });

  it('open-pr: the PR link, the notify, no extras key, and a RepoPrOpened is refused', () => {
    const opening = drive(single({ waiting: { kind: 'open-pr' } }), { type: 'OpenPrApproved' });
    expect(opening.effects).toContainEqual({ type: 'OpenPr', pushBranch: true, openFindings: 0 });
    const done = drive(opening.job, ended('open-pr', { prUrl: A }));
    expect(done.job).toMatchObject({ stage: 'pr', step: null, prUrl: A, prOpenedAt: T1, prDraft: null });
    expect('extras' in done.job).toBe(false);
    expect('updateRepo' in done.job).toBe(false);
    expect(done.effects.find((e) => e.type === 'Notify')).toStrictEqual({ type: 'Notify', text: `Change the contract: PR opened: ${A}` });
    const draft = drive(opening.job, ended('open-pr', { prUrl: C, prDraft: { title: 't', body: 'b', why: 'w' } }));
    expect(draft.effects.find((e) => e.type === 'Notify')).toMatchObject({ text: `Change the contract: branch pushed: make the PR at ${C}` });
    expect(transition(opening.job, ended('open-pr', {}), T1).job.stopped?.reason).toContain('open-pr ended without a PR link');
    expect(rejected(opening.job, { type: 'RepoPrOpened', repo: null, prUrl: A })).toBeNull(); // only while open-pr runs: it does, for the primary
    expect(rejected(single(), { type: 'RepoPrOpened', repo: null, prUrl: A })).toBe('no PR is being opened');
  });

  it('check-pr: the same card with no repos key, and the same carry-on', () => {
    const checking = single({ step: 'check-pr', running: true });
    const none = drive(checking, ended('check-pr', { branchPushed: false, prUrl: null }));
    expect(none.job.step).toBe('open-pr');
    const found = drive(checking, ended('check-pr', { branchPushed: true, prUrl: A }));
    expect(found.job.waiting).toStrictEqual({ kind: 'pr-found', prUrl: A, branchPushed: true });
    const carried = drive(found.job, { type: 'PrFoundDecision', choice: 'carry-on' });
    expect(carried.job).toMatchObject({ stage: 'pr', prUrl: A });
    const pushedOnly = drive(single({ waiting: { kind: 'pr-found', prUrl: null, branchPushed: true } }), { type: 'PrFoundDecision', choice: 'carry-on' });
    expect(pushedOnly.effects).toContainEqual({ type: 'OpenPr', pushBranch: false, openFindings: 0 });
  });

  it('PrMergeRead and BringUpToDate: the primary fields, the same words and an effect with no repo', () => {
    const atPr = single({ prUrl: A, prOpenedAt: T0, prMerge: read({ state: 'conflicts', files: ['a.ts'] }) });
    expect(rejected(atPr, { type: 'BringUpToDate', repo: 'beta' })).toBe('the job has no repo beta');
    expect(rejected(single({ prUrl: A, prMerge: read() }), { type: 'BringUpToDate' })).toBe("the PR doesn't conflict with main, by the last read");
    const started = transition(atPr, { type: 'BringUpToDate' }, T1);
    expect(started.job).toMatchObject({ stage: 'building', step: 'update' });
    expect('updateRepo' in started.job).toBe(false);
    expect(started.effects.find((e) => e.type === 'RunStep')).toMatchObject({ message: expect.stringContaining('The PR conflicts with main.') });
    const back = drive(started.job, ended('update', { mergeDone: true, pushed: true }));
    expect(back.job).toMatchObject({ stage: 'pr', step: null, prMerge: null });
    expect(back.effects[0]).toStrictEqual({ type: 'Notify', text: 'Change the contract: brought up to date with main and pushed' });
    expect(back.effects[1]).toStrictEqual({ type: 'ReadPrMerge' });
    expect(transition(started.job, ended('update', { mergeDone: false }), T1).job.stopped?.reason).toContain('the update ended without finishing the merge with main: nothing was pushed');
    expect(transition(started.job, ended('update', { mergeDone: true, pushed: false }), T1).job.stopped?.reason).toContain('the merge with main is committed but was not pushed');
    const left = drive(started.job, { type: 'StepEnded', step: 'update', outcome: { kind: 'failed', reason: 'x' } }, { type: 'LeaveUpdate' }, ended('leave-update', {}));
    expect(left.effects[0]).toMatchObject({ text: 'Change the contract: left as it was: the merge with main is undone in the worktree, and nothing was pushed' });
    expect(left.effects[1]).toStrictEqual({ type: 'ReadPrMerge' });
    // A read lands on the job's own prMerge; an extra's slot never appears.
    const reread = drive(atPr, { type: 'PrMergeRead', state: 'mergeable', files: [], pr: 'open', checks: null });
    expect(reread.job.prMerge).toMatchObject({ state: 'mergeable', pr: 'open', checks: null });
    expect('extras' in reread.job).toBe(false);
    expect(rejected(single({ prUrl: A, step: 'update' }), { type: 'PrMergeRead', state: 'mergeable', files: [] })).toBe('no PR is open with no step on it');
  });

  it('merge, conflict view and the plan step read as they did', () => {
    const ready = single({ prUrl: A, prMerge: read({ pr: 'open', checks: { total: 1, passed: 1, pending: [], failed: [] } }) });
    expect(mergeBlock(ready)).toBeNull();
    expect(repoConflictsOf(ready, 'alpha')).toBeNull();
    const plan: Job = { ...base(), stage: 'plan', step: 'plan', running: true };
    // An orderProblem on a single-repo job's plan (the runner sends none) isn't looked for any differently: nothing changes without it.
    expect(drive(plan, ended('plan', { planExists: true })).job.waiting).toEqual({ kind: 'approve-plan' });
  });
});
