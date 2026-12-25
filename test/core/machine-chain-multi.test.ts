// MR8 in the machine: the merge chain of a job across repos. Merge all merges each repo's PR in the owner's order, reads the merge commit,
// runs that repo's own deploy and waits for it before the next merge; it stops at the first failure and never reverts anything; and the job
// is Done only once the last repo is merged and deployed. And, for every path this part touches, a single-repo job reads and behaves as before.

import { describe, expect, it } from 'vitest';
import { type Job, type PrChecks, type PrMerge, createJob, waitsOnYou } from '../../src/core/job.js';
import { type Effect, type JobEvent, transition } from '../../src/core/machine.js';
import { chainStopLine, deployOfRepo, mergeAllQuestion, prOf, repoMerged, withExtraPr } from '../../src/core/multirepo.js';

const T0 = '2026-12-24T09:00:00.000Z';
const T1 = '2026-12-24T09:05:00.000Z';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const A = 'https://github.com/example/alpha/pull/11';
const B = 'https://github.com/example/beta/pull/12';
const C = 'https://github.com/example/gamma/pull/13';
const TFS = 'https://tfs.example.test/DefaultCollection/proj/_git/gamma/pullrequest/77';

const checks = (over: Partial<PrChecks> = {}): PrChecks => ({ total: 2, passed: 2, pending: [], failed: [], ...over });
const ready = (over: Partial<PrMerge> = {}): PrMerge => ({ state: 'mergeable', files: [], at: T0, pr: 'open', checks: checks(), ...over });
const PENDING = ready({ checks: checks({ passed: 1, pending: ['build'] }) });

const ORDER = { primary: 'alpha', order: ['alpha', 'beta', 'gamma'] };
const MERGE_ALL: JobEvent = { type: 'MergeAll', ...ORDER };

/** A three-repo job at its three open PRs, each read mergeable (alpha primary, beta after alpha, gamma after beta). */
function atPrs(over: { b?: PrMerge; c?: PrMerge; cUrl?: string } = {}): Job {
  let job: Job = {
    ...createJob({ id: 'job-1', request: 'Change the contract', kind: 'build', repoPath: 'C:/alpha', baseBranch: 'main' }, T0),
    stage: 'pr',
    prUrl: A,
    prOpenedAt: T0,
    prMerge: ready(),
    extras: [
      { name: 'beta', repoPath: 'C:/beta', baseBranch: 'dev', prRemote: 'origin', after: 'alpha' },
      { name: 'gamma', repoPath: 'C:/gamma', baseBranch: 'main', prRemote: 'origin', after: 'beta' },
    ],
  };
  job = withExtraPr(job, 'beta', { url: B, openedAt: T0, merge: over.b ?? ready() });
  return withExtraPr(job, 'gamma', { url: over.cUrl ?? C, openedAt: T0, merge: over.c ?? ready() });
}

function run(job: Job, ...events: JobEvent[]): { job: Job; effects: Effect[]; all: Effect[] } {
  let effects: Effect[] = [];
  const all: Effect[] = [];
  for (const event of events) {
    const t = transition(job, event, T1);
    expect(t.rejected, `${event.type} was rejected`).toBeNull();
    job = t.job;
    effects = t.effects;
    all.push(...t.effects);
  }
  return { job, effects, all };
}
const rejected = (job: Job, event: JobEvent): string | null => transition(job, event, T1).rejected;
const planned = (extra: string | null, mode: 'auto' | 'card' | 'none', sha: string | null, repo: string): JobEvent => ({ type: 'DeployPlanned', mode, repo, sha, restart: false, lines: ['ship'], ...(extra === null ? {} : { extra }) });
const deployed = (extra: string | null, sha: string, ok = true, error: string | null = null): JobEvent => ({ type: 'DeployEnded', ok, steps: [{ line: 'ship', state: ok ? 'ok' : 'failed', output: null }], sha, log: null, error, ...(extra === null ? {} : { extra }) });
const merging = (effects: Effect[]): (string | null)[] => effects.filter((e) => e.type === 'MergeRepo').map((e) => (e as { repo: string | null }).repo);
/** The chain's own note is the last one a move makes: the card's text, which is also the desktop notification. */
const cardText = (effects: Effect[]): string => (effects.filter((e) => e.type === 'Notify').at(-1) as { text: string } | undefined)?.text ?? '';

/** The whole happy path up to (and not including) the last deploy's end, for the tests that stop or finish there. */
function throughBeta(): Job {
  return run(
    atPrs(),
    MERGE_ALL,
    { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A },
    planned(null, 'auto', SHA_A, 'alpha'),
    deployed(null, SHA_A),
    { type: 'RepoMergeEnded', repo: 'beta', ok: true, sha: SHA_B },
    planned('beta', 'auto', SHA_B, 'beta'),
    deployed('beta', SHA_B),
  ).job;
}

describe('Merge all: the chain, in the declared order', () => {
  it('merges alpha, then beta, then gamma, each deploy finishing before the next merge, and is Done only after the last', () => {
    const start = run(atPrs(), MERGE_ALL);
    expect(merging(start.effects)).toEqual([null]);
    expect(start.job.chain).toMatchObject({ armed: false, stopped: null, primary: 'alpha', order: ['alpha', 'beta', 'gamma'] });
    // Only alpha is merging: beta and gamma wait their turn.
    expect(prOf(start.job, null).merging).not.toBeNull();
    expect(prOf(start.job, 'beta').merging).toBeNull();

    // alpha merges: its deploy is planned from the merge commit, and the primary's mirrors follow. Nothing else merges yet.
    const a = run(start.job, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A });
    expect(a.effects).toContainEqual({ type: 'PlanDeploy', sha: SHA_A });
    expect(a.effects).toContainEqual({ type: 'MirrorTrunk' });
    expect(merging(a.effects)).toEqual([]);
    expect(repoMerged(a.job, null)).toBe(true);
    expect(a.job.stage).toBe('pr');

    // alpha's deploy starts and runs: still nothing merges.
    const aPlanned = run(a.job, planned(null, 'auto', SHA_A, 'alpha'));
    expect(aPlanned.effects).toContainEqual({ type: 'Deploy', sha: SHA_A });
    const aRunning = run(aPlanned.job, { type: 'DeployProgress', steps: [{ line: 'ship', state: 'running', output: null }], waitingFor: null, sha: SHA_A, log: null });
    expect(merging(aRunning.effects)).toEqual([]);

    // alpha's deploy finishes OK: now, and only now, beta merges.
    const aDone = run(aRunning.job, deployed(null, SHA_A));
    expect(merging(aDone.effects)).toEqual(['beta']);
    expect(aDone.job.stage).toBe('pr');

    const b = run(aDone.job, { type: 'RepoMergeEnded', repo: 'beta', ok: true, sha: SHA_B });
    expect(b.effects).toContainEqual({ type: 'PlanDeploy', sha: SHA_B, repo: 'beta' });
    expect(merging(b.effects)).toEqual([]);
    // beta's deploy is beta's own: it lives on beta's repo, and alpha's is untouched.
    const bPlanned = run(b.job, planned('beta', 'auto', SHA_B, 'beta'));
    expect(bPlanned.effects).toContainEqual({ type: 'Deploy', sha: SHA_B, repo: 'beta' });
    expect(deployOfRepo(bPlanned.job, 'beta')).toMatchObject({ state: 'running', repo: 'beta', sha: SHA_B });
    expect(deployOfRepo(bPlanned.job, null)).toMatchObject({ state: 'done', repo: 'alpha' });
    const bDone = run(bPlanned.job, deployed('beta', SHA_B));
    expect(merging(bDone.effects)).toEqual(['gamma']);

    const c = run(bDone.job, { type: 'RepoMergeEnded', repo: 'gamma', ok: true, sha: SHA_C });
    expect(c.job.stage).toBe('pr');
    const cPlanned = run(c.job, planned('gamma', 'auto', SHA_C, 'gamma'));
    // The last repo is merged, and still not Done: its deploy has not finished.
    expect(cPlanned.job.stage).toBe('pr');
    const cDone = run(cPlanned.job, deployed('gamma', SHA_C));
    expect(cDone.job.stage).toBe('done');
    expect(cDone.job.chain ?? null).toBeNull();
    expect(merging(cDone.effects)).toEqual([]);
    expect(waitsOnYou(cDone.job)).toBe(false);
  });

  it('a repo with no recipe, or deploy after merge off, settles at once and the chain carries on', () => {
    const a = run(atPrs(), MERGE_ALL, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A });
    const none = run(a.job, planned(null, 'none', SHA_A, 'alpha'));
    expect(merging(none.effects)).toEqual(['beta']);
    expect(deployOfRepo(none.job, null)?.state).toBe('none');
    const b = run(none.job, { type: 'RepoMergeEnded', repo: 'beta', ok: true, sha: SHA_B });
    const off = run(b.job, { ...(planned('beta', 'none', SHA_B, 'beta') as Extract<JobEvent, { type: 'DeployPlanned' }>), off: true });
    expect(deployOfRepo(off.job, 'beta')).toMatchObject({ state: 'none' });
    expect(off.effects.some((e) => e.type === 'Notify' && e.text.includes('beta: deploy after merge is off for beta'))).toBe(true);
    expect(merging(off.effects)).toEqual(['gamma']);
  });

  it('a deploy that asks holds the chain at its card, and Yes (for that repo) runs it and carries on', () => {
    const a = run(atPrs(), MERGE_ALL, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A });
    const asking = run(a.job, planned(null, 'card', SHA_A, 'alpha'));
    expect(deployOfRepo(asking.job, null)?.state).toBe('asking');
    expect(waitsOnYou(asking.job)).toBe(true);
    expect(merging(asking.effects)).toEqual([]);
    const yes = run(asking.job, { type: 'DeployAnswered', choice: 'yes' });
    expect(yes.effects).toContainEqual({ type: 'Deploy', sha: SHA_A });
    expect(merging(run(yes.job, deployed(null, SHA_A)).effects)).toEqual(['beta']);
    // A card for beta's deploy is beta's: the answer names it, and it runs beta's recipe.
    const b = run(yes.job, deployed(null, SHA_A), { type: 'RepoMergeEnded', repo: 'beta', ok: true, sha: SHA_B }, planned('beta', 'card', SHA_B, 'beta'));
    expect(deployOfRepo(b.job, 'beta')?.state).toBe('asking');
    expect(waitsOnYou(b.job)).toBe(true);
    const yesB = run(b.job, { type: 'DeployAnswered', choice: 'yes', extra: 'beta' });
    expect(yesB.effects).toContainEqual({ type: 'Deploy', sha: SHA_B, repo: 'beta' });
  });
});

describe('Merge all: the preflight refuses the whole action before anything merges', () => {
  it('names the one PR that is not mergeable, and nothing changes', () => {
    const conflicting = atPrs({ b: ready({ state: 'conflicts', files: ['src/api.ts'] }) });
    const t = transition(conflicting, MERGE_ALL, T1);
    expect(t.rejected).toBe('beta: Conflicts with dev: Bring up to date first');
    expect(t.effects).toEqual([]);
    expect(t.job).toBe(conflicting);
    expect(merging(t.effects)).toEqual([]);
  });

  it('refuses for a failed check, a draft and a PR that is not read yet, naming it; the first in the order wins', () => {
    expect(rejected(atPrs({ c: ready({ checks: checks({ failed: ['lint'] }) }) }), MERGE_ALL)).toBe('gamma: CI failed: lint');
    expect(rejected(atPrs({ b: ready({ pr: 'draft' }) }), MERGE_ALL)).toBe('beta: Draft PR: mark it ready on GitHub first');
    expect(rejected(atPrs({ b: PENDING }), MERGE_ALL)).toBe('beta: CI running (1 of 2 checks)');
    expect(rejected(atPrs({ b: ready({ state: 'conflicts' }), c: ready({ checks: checks({ failed: ['lint'] }) }) }), MERGE_ALL)).toMatch(/^beta:/);
    const primaryBad: Job = { ...atPrs(), prMerge: ready({ pr: 'closed' }) };
    expect(rejected(primaryBad, MERGE_ALL)).toBe('alpha: The PR is closed on GitHub');
  });

  it('is refused for a single-repo job, for names that are not the job’s repos, and while a step or another merge is on the job', () => {
    const { extras: _x, ...single } = atPrs();
    expect(rejected(single, MERGE_ALL)).toBe('only a job across repos merges all its PRs');
    expect(rejected(atPrs(), { type: 'MergeAll', primary: 'alpha', order: ['alpha', 'beta'] })).toBe("the merge order doesn't name the job's repos");
    expect(rejected({ ...atPrs(), step: 'update', running: true }, MERGE_ALL)).toContain('is on the job');
    const going = run(atPrs(), MERGE_ALL).job;
    expect(rejected(going, MERGE_ALL)).toBe('the PRs are already merging in order');
  });

  it('single Merge is not offered for a job across repos: Merge all is its one merge', () => {
    expect(rejected(atPrs(), { type: 'MergePr' })).toBe('A job across repos merges all its PRs in order: use Merge all');
  });
});

describe('Merge all: the chain stops at the first failure and never reverts', () => {
  it("B's merge refused: C is not merged, A stays merged, and the card says so with B's reason", () => {
    const t = run(
      atPrs(),
      MERGE_ALL,
      { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A },
      planned(null, 'auto', SHA_A, 'alpha'),
      deployed(null, SHA_A),
    );
    expect(merging(t.effects)).toEqual(['beta']);
    const stopped = transition(t.job, { type: 'RepoMergeEnded', repo: 'beta', ok: false, error: 'Pull request is not mergeable: review required' }, T1);
    expect(stopped.rejected).toBeNull();
    expect(merging(stopped.effects)).toEqual([]);
    expect(stopped.effects.map((e) => e.type)).toEqual(['Notify']);
    const job = stopped.job;
    expect(job.chain?.stopped).toMatchObject({ repo: 'beta', reason: 'Pull request is not mergeable: review required' });
    expect(chainStopLine(job, job.chain as NonNullable<Job['chain']>)).toBe('Merged 1 of 3. Stopped at beta: Pull request is not mergeable: review required. alpha merged and deployed; beta and gamma still open.');
    expect(cardText(stopped.effects)).toContain('Merged 1 of 3. Stopped at beta: Pull request is not mergeable: review required. alpha merged and deployed; beta and gamma still open.');
    // C was never touched, A is still merged and deployed, B is open with its refusal kept; the job is at its PRs and waits on Nick.
    expect(repoMerged(job, null)).toBe(true);
    expect(repoMerged(job, 'beta')).toBe(false);
    expect(repoMerged(job, 'gamma')).toBe(false);
    expect(prOf(job, 'gamma').merging).toBeNull();
    expect(prOf(job, 'beta')).toMatchObject({ merging: null, mergeError: 'Pull request is not mergeable: review required' });
    expect(job.stage).toBe('pr');
    expect(waitsOnYou(job)).toBe(true);
  });

  it('a failed deploy of A stops the chain before B: B is never merged, and A is said to be merged, not deployed', () => {
    const a = run(atPrs(), MERGE_ALL, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A }, planned(null, 'auto', SHA_A, 'alpha'));
    const failed = transition(a.job, deployed(null, SHA_A, false, 'ssh: connection refused'), T1);
    expect(failed.rejected).toBeNull();
    expect(merging(failed.effects)).toEqual([]);
    expect(failed.job.chain?.stopped).toMatchObject({ repo: 'alpha' });
    expect(cardText(failed.effects)).toContain('Merged 1 of 3. Stopped at alpha: its deploy failed: ssh: connection refused. alpha merged, not deployed; beta and gamma still open.');
    expect(repoMerged(failed.job, 'beta')).toBe(false);
    expect(prOf(failed.job, 'beta').merging).toBeNull();
    expect(waitsOnYou(failed.job)).toBe(true);
  });

  it('a conflict that appeared after the preflight stops the chain at that repo with its reason, from the stored read', () => {
    const a = run(atPrs(), MERGE_ALL, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A }, planned(null, 'auto', SHA_A, 'alpha'));
    // A read lands while alpha deploys: beta now conflicts. The chain does not act on it until alpha is done.
    const read = run(a.job, { type: 'PrMergeRead', state: 'conflicts', files: ['x.ts'], pr: 'open', checks: checks(), repo: 'beta' });
    expect(merging(read.effects)).toEqual([]);
    const done = transition(read.job, deployed(null, SHA_A), T1);
    expect(merging(done.effects)).toEqual([]);
    expect(done.job.chain?.stopped).toMatchObject({ repo: 'beta', reason: 'Conflicts with dev: Bring up to date first' });
  });

  it('nothing is ever reverted: no event or effect of a stopped chain undoes a merge', () => {
    const stopped = run(throughBeta(), { type: 'RepoMergeEnded', repo: 'gamma', ok: false, error: 'base branch was modified' });
    expect(stopped.job.chain?.stopped).toMatchObject({ repo: 'gamma' });
    // alpha and beta stay merged and deployed; the effects of every later move are notes, merges and deploys: never a revert or a reset.
    expect(repoMerged(stopped.job, null) && repoMerged(stopped.job, 'beta')).toBe(true);
    const everything = [...stopped.all, ...run(stopped.job, { type: 'Cancel' }).all];
    expect(everything.map((e) => e.type).filter((t) => !['Notify', 'CloseJob'].includes(t))).toEqual([]);
  });

  it('Retry from the repo it stopped at (Merge all again) preflights what is left and merges it', () => {
    const stopped = run(throughBeta(), { type: 'RepoMergeEnded', repo: 'gamma', ok: false, error: 'base branch was modified' }).job;
    expect(rejected((({ extras: _x, ...rest }) => rest)(stopped), MERGE_ALL)).not.toBeNull();
    // A preflight on the repos left: gamma now conflicts, so it is refused, naming it.
    const conflicting = withExtraPr(stopped, 'gamma', { merge: ready({ state: 'conflicts' }) });
    expect(rejected(conflicting, MERGE_ALL)).toBe('gamma: Conflicts with main: Bring up to date first');
    const retry = run(stopped, MERGE_ALL);
    expect(merging(retry.effects)).toEqual(['gamma']);
    expect(retry.job.chain?.stopped).toBeNull();
  });

  it('Retry from a failed deploy runs that deploy again (no second merge), and the chain carries on once it is done', () => {
    const a = run(atPrs(), MERGE_ALL, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A }, planned(null, 'auto', SHA_A, 'alpha'), deployed(null, SHA_A, false, 'ssh: connection refused'));
    const retry = run(a.job, MERGE_ALL);
    expect(retry.effects).toContainEqual({ type: 'Deploy', sha: SHA_A });
    expect(merging(retry.effects)).toEqual([]);
    expect(retry.job.chain?.stopped).toBeNull();
    expect(merging(run(retry.job, deployed(null, SHA_A)).effects)).toEqual(['beta']);
  });

  it('Retry on the deploy card itself (Yes) also lets the chain go on once it succeeds', () => {
    const a = run(atPrs(), MERGE_ALL, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A }, planned(null, 'auto', SHA_A, 'alpha'), deployed(null, SHA_A, false, 'x'));
    const yes = run(a.job, { type: 'DeployAnswered', choice: 'yes' });
    expect(yes.job.chain?.stopped).toBeNull();
    expect(merging(run(yes.job, deployed(null, SHA_A)).effects)).toEqual(['beta']);
  });

  it('a deploy put off (Not now) stops the chain there', () => {
    const asking = run(atPrs(), MERGE_ALL, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A }, planned(null, 'card', SHA_A, 'alpha'));
    const off = transition(asking.job, { type: 'DeployAnswered', choice: 'not-now' }, T1);
    expect(off.job.chain?.stopped).toMatchObject({ repo: 'alpha' });
    expect(merging(off.effects)).toEqual([]);
  });

  it('a restart while a repo is merging or deploying stops the chain at it, and Cancel is refused while a merge is going', () => {
    const mid = run(throughBeta(), { type: 'RepoMergeEnded', repo: 'gamma', ok: false, error: 'x' }).job;
    expect(mid.chain?.stopped).not.toBeNull();
    const going = run(atPrs(), MERGE_ALL).job;
    expect(rejected(going, { type: 'Cancel' })).toBe('the PR is being merged: cancel once that ends');
    const restarted = run(going, { type: 'AppRestarted' }).job;
    expect(restarted.chain?.stopped).toMatchObject({ repo: 'alpha' });
    expect(prOf(restarted, null).merging).toBeNull();
    const inDeploy = run(throughBeta(), { type: 'RepoMergeEnded', repo: 'gamma', ok: true, sha: SHA_C }, planned('gamma', 'auto', SHA_C, 'gamma'));
    const afterRestart = run(inDeploy.job, { type: 'AppRestarted' }).job;
    expect(afterRestart.chain?.stopped).toMatchObject({ repo: 'gamma' });
    expect(deployOfRepo(afterRestart, 'gamma')?.state).toBe('failed');
  });

  it('Bring up to date is not taken while the chain is running, and is while it has stopped', () => {
    const chained = run(atPrs(), MERGE_ALL).job;
    const withConflict = withExtraPr(chained, 'beta', { merge: ready({ state: 'conflicts', files: ['a.ts'] }) });
    expect(rejected(withConflict, { type: 'BringUpToDate', repo: 'beta' })).toBe('the PRs are merging in order: wait for it to stop');
  });
});

describe('a TFS repo in the chain', () => {
  const withTfs = (): Job => atPrs({ cUrl: TFS });

  it('is merged by the owner, not by ARIADNE: the chain waits for it, and the preflight only asks that it does not conflict', () => {
    expect(rejected(atPrs({ cUrl: TFS, c: ready({ state: 'conflicts' }) }), MERGE_ALL)).toBe('gamma: Conflicts with main: Bring up to date first');
    const b = run(withTfs(), MERGE_ALL, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A }, planned(null, 'none', SHA_A, 'alpha'), { type: 'RepoMergeEnded', repo: 'beta', ok: true, sha: SHA_B }, planned('beta', 'none', SHA_B, 'beta'));
    expect(merging(b.effects)).toEqual([]);
    expect(cardText(b.effects)).toContain('merge the PR of gamma in its own host');
    expect(prOf(b.job, 'gamma').merging).toBeNull();
    expect(b.job.stage).toBe('pr');
  });

  it('a squash merge, whose merge commit cannot be read, stops the chain with that reason', () => {
    const reason = "couldn't read the merge commit from the PR: main doesn't hold the job's branch yet (a squash merge can't be read), so there is no merge commit to deploy";
    const waiting = run(withTfs(), MERGE_ALL, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A }, planned(null, 'none', SHA_A, 'alpha'), { type: 'RepoMergeEnded', repo: 'beta', ok: true, sha: SHA_B }, planned('beta', 'none', SHA_B, 'beta'));
    // "It is merged" for gamma, with no merge commit to give: the runner can't read one, so the deploy fails to plan and the chain stops.
    const marked = run(waiting.job, { type: 'PrMerged', repo: 'gamma' });
    expect(marked.effects).toContainEqual({ type: 'PlanDeploy', sha: null, repo: 'gamma' });
    const stopped = transition(marked.job, { type: 'DeployPlanned', mode: 'card', repo: 'gamma', sha: null, restart: false, lines: [], error: reason, extra: 'gamma' }, T1);
    expect(stopped.rejected).toBeNull();
    expect(stopped.job.chain?.stopped).toMatchObject({ repo: 'gamma' });
    expect(stopped.job.chain?.stopped?.reason).toContain("a squash merge can't be read");
    expect(cardText(stopped.effects)).toContain('Merged 3 of 3. Stopped at gamma: its deploy failed: couldn');
    expect(cardText(stopped.effects)).toContain('alpha and beta merged and deployed; gamma merged, not deployed.');
    expect(stopped.job.stage).toBe('pr');
  });
});

describe('Merge when checks pass for every repo', () => {
  it('arms each unmerged repo and merges in order as each passes, waiting on running checks', () => {
    const job = atPrs({ b: PENDING });
    const armed = run(job, { type: 'MergeWhenReady', on: true, chain: ORDER });
    // alpha is mergeable now: it merges at once; beta and gamma are armed and wait their turn.
    expect(merging(armed.effects)).toEqual([null]);
    expect(armed.job.chain?.armed).toBe(true);
    expect(prOf(armed.job, 'beta').mergeWhenReady).not.toBeNull();
    expect(prOf(armed.job, 'gamma').mergeWhenReady).not.toBeNull();
    const t = run(armed.job, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A }, planned(null, 'none', SHA_A, 'alpha'));
    // beta's checks are still running: nothing merges, and it stays armed.
    expect(merging(t.effects)).toEqual([]);
    expect(t.job.chain?.stopped).toBeNull();
    expect(t.job.stage).toBe('pr');
    // The read that finds them passed merges beta.
    const passed = run(t.job, { type: 'PrMergeRead', state: 'mergeable', files: [], pr: 'open', checks: checks(), repo: 'beta' });
    expect(merging(passed.effects)).toEqual(['beta']);
  });

  it('gives up (stops the chain, disarmed) on a failed check, and can be cancelled', () => {
    const armed = run(atPrs({ b: PENDING }), { type: 'MergeWhenReady', on: true, chain: ORDER }, { type: 'RepoMergeEnded', repo: null, ok: true, sha: SHA_A }, planned(null, 'none', SHA_A, 'alpha')).job;
    const failed = run(armed, { type: 'PrMergeRead', state: 'mergeable', files: [], pr: 'open', checks: checks({ failed: ['build'] }), repo: 'beta' });
    expect(failed.job.chain?.stopped).toMatchObject({ repo: 'beta', reason: 'CI failed: build' });
    expect(failed.job.chain?.armed).toBe(false);
    expect(prOf(failed.job, 'gamma').mergeWhenReady).toBeNull();
    const cancelled = run(armed, { type: 'MergeWhenReady', on: false });
    expect(cancelled.job.chain ?? null).toBeNull();
    expect(prOf(cancelled.job, 'beta').mergeWhenReady).toBeNull();
    expect(rejected(cancelled.job, { type: 'MergeWhenReady', on: false })).toBe('Merge when checks pass is not on');
  });

  it('refuses to arm when a repo can not pass (a conflict), naming it', () => {
    expect(rejected(atPrs({ c: ready({ state: 'conflicts' }) }), { type: 'MergeWhenReady', on: true, chain: ORDER })).toBe('gamma: Conflicts with main: Bring up to date first');
    expect(rejected(atPrs(), { type: 'MergeWhenReady', on: true })).toBe("the merge order isn't known: try again");
  });
});

describe('marking a repo merged by hand ("It is merged", per repo)', () => {
  it('records that repo, plans its deploy, and leaves the job at its PRs until every repo is merged and deployed', () => {
    let job = run(atPrs(), { type: 'PrMerged', repo: 'beta', sha: SHA_B }).job;
    expect(repoMerged(job, 'beta')).toBe(true);
    expect(job.stage).toBe('pr');
    job = run(job, planned('beta', 'none', SHA_B, 'beta')).job;
    expect(job.stage).toBe('pr');
    job = run(job, { type: 'PrMerged', sha: SHA_A }, { type: 'PrMerged', repo: 'gamma', sha: SHA_C }).job;
    expect(job.stage).toBe('pr');
    job = run(job, planned(null, 'none', SHA_A, 'alpha')).job;
    expect(job.stage).toBe('pr');
    job = run(job, planned('gamma', 'none', SHA_C, 'gamma')).job;
    expect(job.stage).toBe('done');
  });

  it('refuses a repo the job does not have, one already merged, and one that conflicts when marked with no merge commit', () => {
    expect(rejected(atPrs(), { type: 'PrMerged', repo: 'delta' })).toBe('the job has no repo delta');
    const merged = run(atPrs(), { type: 'PrMerged', repo: 'beta', sha: SHA_B }).job;
    expect(rejected(merged, { type: 'PrMerged', repo: 'beta', sha: SHA_B })).toBe('the PR of beta has already merged');
    expect(rejected(atPrs({ b: ready({ state: 'conflicts' }) }), { type: 'PrMerged', repo: 'beta' })).toBe('the PR of beta conflicts with dev: Bring up to date first');
    expect(rejected(atPrs(), { type: 'PrMerged', repo: 'beta', sha: 'not-a-sha' })).toBe('not-a-sha is not a commit sha');
  });

  it('a chain stopped at a repo carries on when that repo is marked merged by hand', () => {
    const stopped = run(throughBeta(), { type: 'RepoMergeEnded', repo: 'gamma', ok: false, error: 'x' }).job;
    const marked = run(stopped, { type: 'PrMerged', repo: 'gamma', sha: SHA_C });
    expect(marked.job.chain?.stopped).toBeNull();
    const done = run(marked.job, planned('gamma', 'auto', SHA_C, 'gamma'), deployed('gamma', SHA_C));
    expect(done.job.stage).toBe('done');
  });
});

describe('the words', () => {
  it('Merge all asks once, naming each PR in order and each follow-up deploy, and says merges are not atomic', () => {
    const q = mergeAllQuestion([
      { name: 'alpha', prUrl: A, trunk: 'main', follow: 'then deploy alpha', byHand: false },
      { name: 'beta', prUrl: B, trunk: 'dev', follow: 'then ask whether to deploy beta', byHand: false },
      { name: 'gamma', prUrl: TFS, trunk: 'main', follow: null, byHand: true },
    ]);
    expect(q).toContain('Merge 3 PRs in this order: alpha (PR #11 into main, then deploy alpha), then beta (PR #12 into dev, then ask whether to deploy beta), then gamma (you merge PR #77');
    expect(q).toContain('is not atomic');
    expect(q).toContain('never reverts');
  });
});

describe('a single-repo job reads and behaves exactly as before, on every path this part touches', () => {
  const PR = 'https://github.com/example/solo/pull/5';
  const solo = (over: Partial<Job> = {}): Job => ({
    ...createJob({ id: 'job-s', request: 'One repo', kind: 'build', repoPath: 'C:/solo', baseBranch: 'main' }, T0),
    stage: 'pr',
    prUrl: PR,
    prOpenedAt: T0,
    prMerge: ready(),
    ...over,
  });
  const keys = (job: Job): string[] => Object.keys(job).sort();

  it('PrMerged goes to Done with the one PlanDeploy and MirrorTrunk effects, exactly, and adds no key', () => {
    const before = solo();
    const t = transition(before, { type: 'PrMerged', sha: SHA_A }, T1);
    expect(t.rejected).toBeNull();
    expect(t.job.stage).toBe('done');
    expect(t.effects).toStrictEqual([{ type: 'PlanDeploy', sha: SHA_A }, { type: 'MirrorTrunk' }]);
    expect(keys(t.job)).toStrictEqual(keys(before));
    expect(t.job.prMerge).toBeNull();
  });

  it('MergePr, MergeWhenReady and MergeEnded behave as before (the single Merge is offered, with its one effect)', () => {
    const merging1 = transition(solo(), { type: 'MergePr' }, T1);
    expect(merging1.rejected).toBeNull();
    expect(merging1.effects[0]).toStrictEqual({ type: 'MergePr' });
    expect(merging1.job.merging).toStrictEqual({ at: T1 });
    expect(merging1.job.chain).toBeUndefined();
    const ended = transition(merging1.job, { type: 'MergeEnded', ok: true, sha: SHA_A }, T1);
    expect(ended.job.stage).toBe('done');
    expect(ended.effects).toContainEqual({ type: 'PlanDeploy', sha: SHA_A });
    expect(transition(solo(), { type: 'MergeAll', ...ORDER }, T1).rejected).toBe('only a job across repos merges all its PRs');
    expect(transition(solo({ prMerge: ready({ checks: checks({ passed: 1, pending: ['build'] }) }) }), { type: 'MergeWhenReady', on: true }, T1).job.mergeWhenReady).toStrictEqual({ at: T1 });
    expect(transition(solo(), { type: 'RepoMergeEnded', repo: null, ok: true }, T1).rejected).toBe('no such repo to merge');
  });

  it('the deploy events run as they always did: effects carry no repo, the deploy is the job’s own, and Done waits for nothing else', () => {
    const done = transition(solo(), { type: 'PrMerged', sha: SHA_A }, T1).job;
    const p = transition(done, { type: 'DeployPlanned', mode: 'auto', repo: 'solo', sha: SHA_A, restart: false, lines: ['ship'] }, T1);
    expect(p.rejected).toBeNull();
    expect(p.effects).toStrictEqual([{ type: 'Deploy', sha: SHA_A }]);
    expect(p.job.deploy).toMatchObject({ state: 'running', repo: 'solo' });
    expect(Object.keys(p.job).includes('chain')).toBe(false);
    const e = transition(p.job, { type: 'DeployEnded', ok: false, steps: [], sha: SHA_A, log: null, error: 'boom' }, T1);
    expect(e.job.deploy).toMatchObject({ state: 'failed', error: 'boom' });
    expect(e.job.stage).toBe('done');
    expect(e.effects.map((x) => x.type)).toStrictEqual(['Notify']);
    expect((e.effects[0] as { text: string }).text).toBe('One repo: deploy of aaaaaaa failed: boom');
    // The old rule still holds: a deploy is planned only for a job in Done.
    expect(transition(solo(), { type: 'DeployPlanned', mode: 'auto', repo: 'solo', sha: SHA_A, restart: false, lines: [] }, T1).rejected).toBe('no merged job is waiting for its deploy to be planned');
  });

  it('Cancel, a restart and the board’s waiting rule add no key to a single-repo job', () => {
    const cancelled = transition(solo(), { type: 'Cancel' }, T1).job;
    expect(Object.keys(cancelled).includes('chain')).toBe(false);
    const restarted = transition(solo({ merging: { at: T0 } }), { type: 'AppRestarted' }, T1).job;
    expect(Object.keys(restarted).includes('chain')).toBe(false);
    expect(restarted.mergeError).toBe('the app stopped while merging: if the PR merged, the app sees it within a few minutes');
    expect(waitsOnYou(solo())).toBe(false);
    expect(waitsOnYou(solo({ chain: null }))).toBe(false);
  });

  it('PrMergeRead and BringUpToDate on a single-repo job are unchanged', () => {
    const read = transition(solo(), { type: 'PrMergeRead', state: 'conflicts', files: ['a.ts'], pr: 'open', checks: checks() }, T1);
    expect(read.job.prMerge).toMatchObject({ state: 'conflicts', files: ['a.ts'] });
    expect(read.effects).toStrictEqual([]);
    const update = transition(read.job, { type: 'BringUpToDate' }, T1);
    expect(update.rejected).toBeNull();
    expect(update.job.step).toBe('update');
  });
});
