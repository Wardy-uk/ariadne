// An answer from the phone goes through the window's own calls (actions.ts), notes "from the phone" in the job's
// activity, and is refused, with its reason, when it is stale or not on the allowed list.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ANSWERED_ON_LAPTOP, PAUSE_NOT_YET, type PhoneAction, applyAction } from '../../src/app/phone.js';
import { LIMITS } from '../../src/app/report.js';
import type { Store } from '../../src/store/store.js';
import { approvalOn, asks, atPlan, building, finished, phoneWorld } from './phone-world.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

function setup() {
  const world = phoneWorld();
  stores.push(world.store);
  return world;
}

let nextAction = 1;
const action = (target: string, ref: string, verb: string, over: Partial<PhoneAction> = {}): PhoneAction => ({
  id: nextAction++,
  target,
  ref,
  verb,
  answerId: null,
  note: null,
  on: null,
  ...over,
});

describe('a queued action goes through the window\'s own path', () => {
  it('approve calls the window\'s Yes, and the card is answered allowed', async () => {
    const t = setup();
    t.add('job-a1', ...building, approvalOn('aaaa0001'));
    const r = await applyAction(action('wait', 'approval-aaaa0001', 'approve'), t.deps);
    expect(r).toEqual({ result: 'done', reason: null });
    expect(t.spy.approve).toHaveBeenCalledWith('aaaa0001', true);
    expect(t.job('job-a1').approvals).toEqual([]);
    expect(t.notes).toEqual([{ jobId: 'job-a1', text: 'approved the prompt from the phone' }]);
  });

  it('deny answers it denied', async () => {
    const t = setup();
    t.add('job-a2', ...building, approvalOn('aaaa0002'));
    expect(await applyAction(action('wait', 'approval-aaaa0002', 'deny'), t.deps)).toEqual({ result: 'done', reason: null });
    expect(t.spy.approve).toHaveBeenCalledWith('aaaa0002', false);
    expect(t.job('job-a2').approvals).toEqual([]);
    expect(t.notes.at(-1)?.text).toBe('denied the prompt from the phone');
  });

  it('answer with a note answers the question with that text', async () => {
    const t = setup();
    t.add('job-a3', ...building, asks);
    const r = await applyAction(action('wait', t.waitOf('job-a3'), 'answer', { answerId: 'answer', note: 'The left one' }), t.deps);
    expect(r.result).toBe('done');
    expect(t.spy.answer).toHaveBeenCalledWith('job-a3', { type: 'QuestionAnswered', answer: 'The left one' });
    expect(t.job('job-a3').waiting).toBeNull();
    expect(t.job('job-a3').running).toBe(true);
    expect(t.notes.at(-1)?.text).toBe('answered the question from the phone');
  });

  it('plan-ok approves the plan, and send-back sends it back with the note', async () => {
    const t = setup();
    t.add('job-a4', ...atPlan);
    expect((await applyAction(action('wait', t.waitOf('job-a4'), 'plan-ok'), t.deps)).result).toBe('done');
    expect(t.spy.answer).toHaveBeenCalledWith('job-a4', { type: 'PlanApproved' });
    expect(t.job('job-a4').stage).toBe('building');

    t.add('job-a5', ...atPlan);
    expect((await applyAction(action('wait', t.waitOf('job-a5'), 'send-back', { note: 'Smaller, please' }), t.deps)).result).toBe('done');
    expect(t.spy.answer).toHaveBeenCalledWith('job-a5', { type: 'PlanRejected', feedback: 'Smaller, please' });
    expect(t.job('job-a5')).toMatchObject({ step: 'plan', running: true, waiting: null });
    expect(t.notes.map((n) => n.text)).toEqual(['approved the plan from the phone', 'sent the plan back from the phone']);
  });

  it('merge goes through runner.mergeNow, and its refusal comes back as the reason', async () => {
    const t = setup();
    t.add('job-a6');
    const r = await applyAction(action('job', 'job-a6', 'merge'), t.deps);
    expect(t.spy.answer).toHaveBeenCalledWith('job-a6', { type: 'MergePr' });
    expect(t.runner.mergeNow).toHaveBeenCalledWith('job-a6');
    expect(r).toEqual({ result: 'refused', reason: 'CI failed: build' });
    expect(t.notes.at(-1)).toEqual({ jobId: 'job-a6', text: 'refused from the phone (merge): CI failed: build' });

    t.runner.mergeNow.mockResolvedValueOnce(null);
    expect(await applyAction(action('job', 'job-a6', 'merge'), t.deps)).toEqual({ result: 'done', reason: null });
    expect(t.notes.at(-1)?.text).toBe('merged the PR from the phone');
  });

  it('keep-going sets the project\'s switch', async () => {
    const t = setup();
    expect(await applyAction(action('project', 'Phone', 'keep-going', { on: true }), t.deps)).toEqual({ result: 'done', reason: null });
    expect(t.spy.keepGoing).toHaveBeenCalledWith('Phone', true);
    expect(t.store.keepGoing('Phone')).toBe(true);
    await applyAction(action('project', 'Phone', 'keep-going', { on: false }), t.deps);
    expect(t.store.keepGoing('Phone')).toBe(false);
  });

  it("start on a project is Projects.start's: done when it adds the job, refused with its reason, never Start anyway", async () => {
    const t = setup();
    expect(await applyAction(action('project', 'Phone', 'start', { answerId: 'P1' }), t.deps)).toEqual({ result: 'done', reason: null });
    expect(t.spy.projectStart).toHaveBeenCalledWith('Phone', 'P1');
    expect(t.projects.start).toHaveBeenCalledWith('Phone', 'P1', false);

    expect(await applyAction(action('project', 'Phone', 'start', { answerId: 'P9' }), t.deps)).toEqual({
      result: 'refused',
      reason: 'Phone has no planned job P9',
    });
    expect(await applyAction(action('project', 'Nope', 'start', { answerId: 'P1' }), t.deps)).toEqual({ result: 'refused', reason: 'no project called Nope' });
    expect(t.projects.start.mock.calls.every(([, , anyway]) => anyway === false)).toBe(true);
  });

  it('start with no item id is refused before anything is called, and keep-going still works beside it', async () => {
    const t = setup();
    expect(await applyAction(action('project', 'Phone', 'start'), t.deps)).toEqual({ result: 'refused', reason: 'start needs the item id' });
    expect(await applyAction(action('project', 'Phone', 'start', { answerId: '  ' }), t.deps)).toMatchObject({ result: 'refused', reason: 'start needs the item id' });
    expect(t.projects.start).not.toHaveBeenCalled();
    expect(await applyAction(action('project', 'Phone', 'keep-going', { on: true }), t.deps)).toEqual({ result: 'done', reason: null });
  });

  it('ctl start, the phone and the window all reach Projects.start, and none holds its own canStart', () => {
    const src = (...p: string[]): string => readFileSync(join(ROOT, ...p), 'utf8');
    const control = src('src', 'control.ts');
    expect(control).toMatch(/projects\.startRequest\(/);
    for (const file of [control, src('src', 'app', 'phone.ts'), src('src', 'app', 'actions.ts'), src('src', 'app', 'main.ts')]) {
      expect(file).not.toMatch(/canStart\(/);
    }
    expect(src('src', 'app', 'actions.ts')).toMatch(/projects\.start\(name, plannedId, false\)/);
    expect(src('src', 'app', 'phone.ts')).toMatch(/deps\.actions\.projectStart\(/);
    // The window's button calls it too, with Start anyway as the window sends it.
    expect(src('src', 'app', 'main.ts')).toMatch(/CHANNELS\.projectStart,[\s\S]*?projects\.start\(/);
  });

  it("main.ts's window handlers call the same shared actions, and the phone is given them", () => {
    const main = readFileSync(join(ROOT, 'src', 'app', 'main.ts'), 'utf8');
    expect(main).toMatch(/ipcMain\.handle\(CHANNELS\.answer,[^\n]*=> actions\.answer\(/);
    expect(main).toMatch(/ipcMain\.handle\(CHANNELS\.approve,[^\n]*=> actions\.approve\(/);
    expect(main).toMatch(/ipcMain\.handle\(CHANNELS\.projectKeepGoing,[^\n]*=> actions\.keepGoing\(/);
    expect(main).toMatch(/const actions = windowActions\(\{ runner, projects(, who: [^\n]*)? \}\)/);
    expect(main).toMatch(/applyAction\(action, \{[\s\S]*?\n\s+actions,/);
    // The window's handlers hold no answer logic of their own any more.
    expect(main).not.toMatch(/runner\.answerApproval\(|projects\.setKeepGoing\(|runner\.mergeNow\(/);
  });
});

describe('a stale action is refused with its reason, never applied to what is there now', () => {
  it('approve for a card already answered in the window', async () => {
    const t = setup();
    t.add('job-b1', ...building, approvalOn('bbbb0001'));
    t.add('job-b2', ...building, approvalOn('bbbb0002'));
    expect(t.actions.approve('bbbb0001', false)).toBeNull(); // the window's No
    t.spy.approve.mockClear();
    const r = await applyAction(action('wait', 'approval-bbbb0001', 'approve'), t.deps);
    expect(r).toEqual({ result: 'refused', reason: ANSWERED_ON_LAPTOP });
    expect(t.spy.approve).not.toHaveBeenCalled();
    expect(t.job('job-b2').approvals.map((a) => a.id)).toEqual(['bbbb0002']);
  });

  it('plan-ok for a plan sent back and asked again', async () => {
    const t = setup();
    t.add('job-b3', ...atPlan);
    const old = t.waitOf('job-b3');
    expect(t.actions.answer('job-b3', { type: 'PlanRejected', feedback: 'again' })).toBeNull();
    expect(t.dispatch('job-b3', finished('plan', { planExists: true }))).toBeNull();
    const fresh = t.waitOf('job-b3');
    expect(fresh).not.toBe(old);
    t.spy.answer.mockClear();
    const r = await applyAction(action('wait', old, 'plan-ok'), t.deps);
    expect(r.result).toBe('refused');
    expect(r.reason).toMatch(/moved on/);
    expect(t.spy.answer).not.toHaveBeenCalled();
    expect(t.job('job-b3').waiting).toEqual({ kind: 'approve-plan' });
    expect(t.notes.at(-1)?.text).toMatch(/^refused from the phone \(plan-ok\)/);
  });

  it('an answer for a job that has moved to another stage', async () => {
    const t = setup();
    t.add('job-b4', ...building, asks);
    const old = t.waitOf('job-b4');
    expect(t.actions.answer('job-b4', { type: 'QuestionAnswered', answer: 'that one' })).toBeNull();
    expect(t.dispatch('job-b4', finished('build', { hasChanges: true }))).toBeNull();
    expect(t.job('job-b4').stage).toBe('review');
    const before = JSON.stringify(t.store.allJobs());
    const r = await applyAction(action('wait', old, 'answer', { note: 'late' }), t.deps);
    expect(r.result).toBe('refused');
    expect(r.reason).toContain(ANSWERED_ON_LAPTOP);
    expect(JSON.stringify(t.store.allJobs())).toBe(before);
  });

  it('an action for a job no longer on the board', async () => {
    const t = setup();
    expect(await applyAction(action('wait', 'job-gone.plan.2', 'plan-ok'), t.deps)).toEqual({ result: 'refused', reason: 'no job job-gone on the board any more' });
    expect(await applyAction(action('job', 'job-gone', 'merge'), t.deps)).toEqual({ result: 'refused', reason: 'no job job-gone on the board any more' });
    expect(t.runner.mergeNow).not.toHaveBeenCalled();
  });
});

describe('actions outside the allowed list are refused', () => {
  it('refuses each with a reason, and nothing in the store changes', async () => {
    const t = setup();
    t.add('job-c1', ...atPlan);
    t.add('job-c2', ...building, approvalOn('cccc0001'));
    const plan = t.waitOf('job-c1');
    const before = JSON.stringify([t.store.allJobs(), t.store.keepGoing('Phone'), t.store.dismissals()]);
    const refusals: [PhoneAction, string | RegExp][] = [
      [action('job', 'job-c1', 'pause'), PAUSE_NOT_YET],
      [action('job', 'job-c1', 'resume'), PAUSE_NOT_YET],
      [action('wait', plan, 'frobnicate'), /frobnicate isn't allowed/],
      [action('repo', 'demo', 'approve'), /repo isn't something the phone can act on/],
      [action('job', 'job-c1', 'start'), /start isn't allowed/],
      [action('job', 'job-c1', 'clear'), /clear isn't allowed/],
      [action('job', 'job-c1', 'cancel'), /cancel isn't allowed/],
      [action('project', 'Phone', 'skip'), /skip isn't allowed/],
      [action('project', 'Phone', 'start'), /start needs the item id/],
      [action('job', 'job-c1', 'deploy'), /deploy isn't allowed/],
      [action('job', 'job-c1', 'restart'), /restart isn't allowed/],
      [action('wait', 'approval-cccc0001', 'remember'), /remember isn't allowed/],
      [action('wait', plan, 'approve'), /answered with plan-ok or send-back, not approve/],
      [action('wait', 'approval-cccc0001', 'plan-ok'), /answered with approve or deny, not plan-ok/],
      [action('wait', plan, 'send-back'), /send-back needs a note/],
      [action('project', 'Phone', 'keep-going'), /keep going needs on/],
    ];
    for (const [a, why] of refusals) {
      const r = await applyAction(a, t.deps);
      expect(r.result, `${a.target} ${a.verb}`).toBe('refused');
      expect(r.reason, `${a.target} ${a.verb}`).toMatch(why);
      expect((r.reason ?? '').length).toBeLessThanOrEqual(LIMITS.reason);
    }
    expect(await applyAction(null, t.deps)).toMatchObject({ result: 'refused' });
    expect(await applyAction({ id: 9 }, t.deps)).toMatchObject({ result: 'refused' });
    expect(JSON.stringify([t.store.allJobs(), t.store.keepGoing('Phone'), t.store.dismissals()])).toBe(before);
    expect(t.spy.approve).not.toHaveBeenCalled();
    expect(t.spy.answer).not.toHaveBeenCalled();
    expect(t.spy.keepGoing).not.toHaveBeenCalled();
  });

  it('cuts a long reason to 300 characters', async () => {
    const t = setup();
    t.add('job-d1');
    t.runner.mergeNow.mockResolvedValueOnce('no '.repeat(400));
    const r = await applyAction(action('job', 'job-d1', 'merge'), t.deps);
    expect(r.result).toBe('refused');
    expect(r.reason?.length).toBeLessThanOrEqual(300);
    expect(r.reason?.length).toBeGreaterThan(0);
  });
});
