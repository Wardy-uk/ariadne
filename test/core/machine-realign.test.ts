// A failed deployedSha check on a merged job's deploy: the diagnosis it keeps, and Realign as the machine moves it:
// asked only for the same content under another commit id, run only on Nick's press, then the deploy again.

import { describe, expect, it } from 'vitest';
import { deployStatus, diagnosisViewOf } from '../../src/app/board.js';
import { ANSWERS } from '../../src/app/api.js';
import type { LiveDiagnosis } from '../../src/core/deploy.js';
import { type Deploy, type Job, createJob, waitsOnYou } from '../../src/core/job.js';
import { type JobEvent, realignRefusal, transition } from '../../src/core/machine.js';

const T0 = '2026-12-16T09:00:00.000Z';
const T1 = '2026-12-16T09:05:00.000Z';
const sha = (c: string): string => c.repeat(40);
const LIVE = sha('a');
const MATCH = sha('b');
const TREE = sha('1');
const MERGE = sha('c');

const same = (over: Partial<Extract<LiveDiagnosis, { case: 'same-content' }>> = {}): LiveDiagnosis => ({
  case: 'same-content',
  host: 'pi5',
  live: LIVE,
  match: MATCH,
  plan: { host: 'pi5', checkout: '/mnt/data/nuero', branch: 'main', live: LIVE, match: MATCH, tree: TREE },
  refused: null,
  ...over,
});
const diverged: LiveDiagnosis = { case: 'diverged', host: 'pi5', live: LIVE, trunk: 'main', hostOnly: [{ sha: LIVE, subject: 'hotfix' }], more: false };
const unknown: LiveDiagnosis = { case: 'unknown', host: 'pi5', live: LIVE, why: 'ssh timed out' };

function failed(diagnosis: LiveDiagnosis | null, over: Partial<Deploy> = {}): Job {
  const deploy: Deploy = {
    sha: MERGE,
    repo: 'neuro',
    restart: false,
    state: 'failed',
    steps: [{ line: 'fast-forward live', state: 'pending', output: null }],
    log: 'C:/data/deploys/neuro-1.log',
    error: "deployedSha: the live commit aaaaaaa isn't in C:/nuero",
    waitingFor: null,
    diagnosis,
    ...over,
  };
  return { ...createJob({ id: 'job-1', request: 'docs only', kind: 'build', repoPath: 'C:/nuero', baseBranch: 'main' }, T0), stage: 'done', deploy };
}

const run = (job: Job, event: JobEvent) => transition(job, event, T1);

describe('a failed deployedSha check keeps its diagnosis', () => {
  const steps = [{ line: 'fast-forward live', state: 'pending' as const, output: null }];
  const running = (): Job => failed(null, { state: 'running' });

  it('on the failed deploy, from DeployEnded', () => {
    const t = run(running(), { type: 'DeployEnded', ok: false, steps, sha: MERGE, log: 'C:/l.log', error: 'x', diagnosis: same() });
    expect(t.job.deploy).toMatchObject({ state: 'failed', diagnosis: same() });
    expect(waitsOnYou(t.job)).toBe(true);
  });

  it('is gone once the deploy runs again, and a success never carries one', () => {
    const retry = run(failed(same()), { type: 'DeployAnswered', choice: 'yes' });
    expect(retry.job.deploy).toMatchObject({ state: 'running', diagnosis: null });
    const done = run(running(), { type: 'DeployEnded', ok: true, steps, sha: MERGE, log: null, error: null, diagnosis: same() });
    expect(done.job.deploy?.diagnosis).toBeNull();
  });
});

describe('Realign', () => {
  it('does nothing until pressed: the failed card only waits, with the exact commands in its view', () => {
    const job = failed(same());
    expect(waitsOnYou(job)).toBe(true);
    const view = diagnosisViewOf(job.deploy as Deploy, 'C:/nuero');
    expect(view?.kind).toBe('same-content');
    expect(view?.realign).toMatchObject({ to: MATCH, label: 'Realign pi5 to bbbbbbb' });
    expect(view?.commands).toHaveLength(2);
    expect(view?.commands[0]).toBe(`git push pi5:/mnt/data/nuero ${MATCH}:refs/ariadne/realign-bbbbbbb`);
    expect(view?.commands[1]).toMatch(/^ssh pi5 cd '\/mnt\/data\/nuero' && .* && git update-ref -m 'ariadne: realign to bbbbbbb' refs\/heads\/main /);
    expect(view?.realign?.question).toContain('no file changes');
  });

  it('on the press: runs, waits on nothing, and asks the runner to realign to the commit the card showed', () => {
    const t = run(failed(same()), { type: 'DeployRealign', to: MATCH });
    expect(t.rejected).toBeNull();
    expect(t.job.deploy).toMatchObject({ state: 'running', realigning: true });
    expect(t.effects.filter((e) => e.type === 'Realign')).toEqual([{ type: 'Realign', live: LIVE, to: MATCH }]);
    expect(t.effects.some((e) => e.type === 'Deploy')).toBe(false);
    expect(waitsOnYou(t.job)).toBe(false);
    expect(deployStatus(t.job)).toBe('Realigning pi5 to bbbbbbb, then deploying ccccccc of neuro again…');
    // A second press, or an answer to the deploy card, while it runs is refused.
    expect(run(t.job, { type: 'DeployRealign', to: MATCH }).rejected).toMatch(/already realigning/);
    expect(run(t.job, { type: 'DeployAnswered', choice: 'yes' }).rejected).toBe('the deploy is already running');
  });

  it.each([
    ['trees differ: the host has commits of its own (case b)', diverged, /nothing to realign/],
    ["it couldn't tell (case c)", unknown, /nothing to realign/],
    ['no diagnosis at all', null, /nothing to realign/],
    ['the host has uncommitted changes to tracked files', same({ refused: "pi5's checkout has uncommitted changes to tracked files (a.js)" }), /Realign is refused: pi5's checkout has uncommitted changes/],
    ['the card has changed since it was drawn', same({ match: sha('d') }), /the card has changed/],
  ])('is refused, with no effect, when %s', (_name, diagnosis, why) => {
    const t = run(failed(diagnosis), { type: 'DeployRealign', to: MATCH });
    expect(t.rejected).toMatch(why);
    expect(t.effects).toEqual([]);
    expect(t.job.deploy?.state).toBe('failed');
    expect(realignRefusal(failed(diagnosis), MATCH)).toMatch(why);
  });

  it('is refused when the deploy is not a failed one', () => {
    for (const state of ['asking', 'running', 'done', 'not-now'] as const) {
      expect(run(failed(same(), { state }), { type: 'DeployRealign', to: MATCH }).rejected, state).toMatch(/only for a failed deploy/);
    }
    expect(run({ ...failed(same()), deploy: null }, { type: 'DeployRealign', to: MATCH }).rejected).toBe('no deploy is waiting');
  });

  it('a case (b) card offers no Realign and lists the host-only commits; Not now leaves it', () => {
    const job = failed(diverged);
    const view = diagnosisViewOf(job.deploy as Deploy, 'C:/nuero');
    expect(view).toMatchObject({ kind: 'diverged', realign: null, commands: [], commits: ['aaaaaaa hotfix'] });
    const left = run(job, { type: 'DeployAnswered', choice: 'not-now' });
    expect(left.job.deploy?.state).toBe('not-now');
    expect(waitsOnYou(left.job)).toBe(false);
    expect(left.effects.some((e) => e.type === 'Realign' || e.type === 'Deploy')).toBe(false);
  });

  it("a case (c) card says why it couldn't tell, and offers no Realign", () => {
    const view = diagnosisViewOf(failed(unknown).deploy as Deploy, 'C:/nuero');
    expect(view).toMatchObject({ kind: 'unknown', realign: null, commands: [] });
    expect(view?.headline).toBe("the live commit aaaaaaa isn't in C:/nuero, and ARIADNE couldn't tell why: ssh timed out.");
  });

  it('a refused case (a) card shows no commands and no button, only why', () => {
    const view = diagnosisViewOf(failed(same({ refused: 'dirty' })).deploy as Deploy, 'C:/nuero');
    expect(view).toMatchObject({ kind: 'same-content', realign: null, commands: [], refused: 'dirty' });
  });
});

describe('what Realign did, on the job', () => {
  const pressed = (): Job => run(failed(same()), { type: 'DeployRealign', to: MATCH }).job;
  const commands = ['git push pi5:/mnt/data/nuero …', 'ssh pi5 …'];

  it('ok: records what ran and runs the deploy again from its first step, the old diagnosis gone', () => {
    const t = run(pressed(), { type: 'DeployRealigned', ok: true, host: 'pi5', to: MATCH, commands, result: 'moved main on pi5' });
    expect(t.rejected).toBeNull();
    expect(t.effects.filter((e) => e.type === 'Deploy')).toEqual([{ type: 'Deploy', sha: MERGE }]);
    expect(t.job.deploy).toMatchObject({ state: 'running', realigning: false, diagnosis: null, log: null });
    expect(t.job.deploy?.realigns).toEqual([{ at: T1, host: 'pi5', to: MATCH, commands, ok: true, result: 'moved main on pi5' }]);
  });

  it('not ok: fails the deploy with why, keeps the diagnosis (Realign can be pressed again) and logs the attempt', () => {
    const t = run(pressed(), { type: 'DeployRealigned', ok: false, host: 'pi5', to: MATCH, commands, result: "pi5 refused: its checks failed\nmore" });
    expect(t.job.deploy).toMatchObject({ state: 'failed', realigning: false, diagnosis: same(), error: 'Realign pi5 to bbbbbbb failed: pi5 refused: its checks failed' });
    expect(t.job.deploy?.realigns).toEqual([{ at: T1, host: 'pi5', to: MATCH, commands, ok: false, result: 'pi5 refused: its checks failed\nmore' }]);
    expect(t.effects.some((e) => e.type === 'Deploy' || e.type === 'Realign')).toBe(false);
    expect(waitsOnYou(t.job)).toBe(true);
    // The record survives the next attempt.
    expect(run(t.job, { type: 'DeployAnswered', choice: 'yes' }).job.deploy?.realigns).toHaveLength(1);
  });

  it('is accepted only while a realign is running, and a deploy ending meanwhile is refused', () => {
    expect(run(failed(same()), { type: 'DeployRealigned', ok: true, host: 'pi5', to: MATCH, commands, result: 'x' }).rejected).toBe('no realign is running');
    expect(run(pressed(), { type: 'DeployEnded', ok: false, steps: [], sha: MERGE, log: null, error: 'x' }).rejected).toMatch(/being realigned/);
  });

  it('an app restart mid-realign hands it back as a failed deploy, the diagnosis kept', () => {
    const t = run(pressed(), { type: 'AppRestarted' });
    expect(t.job.deploy).toMatchObject({ state: 'failed', realigning: false, diagnosis: same() });
  });

  it("only Nick's press is in ANSWERS: the runner's result is not", () => {
    expect(ANSWERS).toContain('DeployRealign');
    expect(ANSWERS as readonly string[]).not.toContain('DeployRealigned');
  });
});
