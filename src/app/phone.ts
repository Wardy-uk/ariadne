// An answer from the phone: an action Nick queued in NEURO (N1), collected by the reporter, applied here exactly as his
// click in the window would be, through the window's own calls (actions.ts), so every rule still holds.
//
// An allowlist, not a denylist: only the verbs below are ever applied. A wait is checked against the waits there are
// now (report.ts `currentWaits`) before anything is called, so an answer meant for a card already answered on the
// laptop, or for a plan since sent back and asked again, is refused with its reason and never lands on what is there now.

import type { Job } from '../core/job.js';
import { isMoscow, neuroTaskOf, skipKey } from '../core/project.js';
import { phoneAllows } from '../core/reach.js';
import type { PlannedDraft } from '../core/workitem.js';
import type { WindowActions } from './actions.js';
import { LIMITS, type PhoneWait } from './report.js';

/** An action as N1's collect hands it over. */
export interface PhoneAction {
  id: number;
  target: string;
  ref: string;
  verb: string;
  answerId: string | null;
  note: string | null;
  on: boolean | null;
  /** For add-job: the job to plan, `{ repo, request, doneWhen?, moscow?, neuroTask: { id, title } }`, checked by `addJobDraftOf`. */
  job?: unknown;
  queuedAt?: string;
  via?: string;
}

/** What NEURO is told back: done, or refused with why (at most 300 characters, never empty). */
export type ActionResult = { result: 'done'; reason: null } | { result: 'refused'; reason: string };

export const PAUSE_NOT_YET = "Pause isn't in ARIADNE yet (D2)";
export const ANSWERED_ON_LAPTOP = 'already answered on the laptop';

/** What applying an action needs: the waits there are now, the jobs, the window's calls, and the job's activity. */
export interface PhoneDeps {
  waits: () => PhoneWait[];
  jobs: () => Job[];
  actions: WindowActions;
  /** A line in the job's activity, as the job screen shows it. */
  note: (jobId: string, text: string) => void;
}

const WAIT_VERBS: Record<PhoneWait['does'], readonly string[]> = {
  approval: ['approve', 'deny'],
  question: ['answer'],
  plan: ['plan-ok', 'send-back'],
};

const done = (): ActionResult => ({ result: 'done', reason: null });
const refused = (why: string): ActionResult => {
  const line = why.replace(/\s+/g, ' ').trim() || 'refused';
  return { result: 'refused', reason: line.length > LIMITS.reason ? `${line.slice(0, LIMITS.reason - 1)}…` : line };
};

/** Applies one collected action, or refuses it. Never throws. */
export async function applyAction(raw: unknown, deps: PhoneDeps): Promise<ActionResult> {
  const action = raw as Partial<PhoneAction> | null;
  if (!action || typeof action !== 'object' || typeof action.verb !== 'string' || typeof action.ref !== 'string') {
    return refused("that isn't an action ARIADNE understands");
  }
  const { target, verb, ref } = action;
  let jobId: string | null = null;
  try {
    const outcome = await decideAndApply(action as PhoneAction, deps, (id) => (jobId = id));
    if (outcome.result === 'refused' && jobId !== null) deps.note(jobId, `refused from the phone (${verb}): ${outcome.reason}`);
    return outcome;
  } catch (err) {
    const why = refused(`${target} ${verb} on ${ref} failed: ${err instanceof Error ? err.message : String(err)}`);
    if (jobId !== null) deps.note(jobId, `refused from the phone (${verb}): ${why.reason}`);
    return why;
  }
}

async function decideAndApply(action: PhoneAction, deps: PhoneDeps, onJob: (jobId: string) => void): Promise<ActionResult> {
  const { target, verb, ref } = action;
  const note = typeof action.note === 'string' ? action.note.trim() : '';

  if (target === 'wait') {
    // What the phone may do is the shared rule table's phone column (core/reach.ts), not a list of its own.
    if (!phoneAllows('wait', verb)) return refused(`${verb} isn't allowed from the phone`);
    const wait = deps.waits().find((w) => w.id === ref);
    if (!wait) {
      // The refusal goes in the job's activity too, when the ref names a job still on the board.
      const named = deps.jobs().find((j) => j.id === ref.split('.')[0] && j.cleared === null);
      if (named) onJob(named.id);
      return refused(staleWhy(ref, deps));
    }
    onJob(wait.jobId);
    if (!WAIT_VERBS[wait.does].includes(verb)) return refused(`this card is answered with ${WAIT_VERBS[wait.does].join(' or ')}, not ${verb}`);
    if ((verb === 'send-back' || verb === 'answer') && !note) return refused(`${verb} needs a note`);
    if (verb === 'answer' && action.answerId !== null && action.answerId !== undefined && action.answerId !== 'answer') {
      return refused(`${action.answerId} is not one of this card's answers`);
    }
    const said = await answerWait(wait, verb, note, deps.actions);
    if (said !== null) return refused(said);
    deps.note(wait.jobId, `${DID[verb]} from the phone`);
    return done();
  }

  if (target === 'job') {
    if (verb === 'pause' || verb === 'resume') return refused(PAUSE_NOT_YET);
    if (!phoneAllows('job', verb)) return refused(`${verb} isn't allowed from the phone`);
    const job = deps.jobs().find((j) => j.id === ref && j.cleared === null);
    if (!job) return refused(`no job ${ref} on the board any more`);
    onJob(job.id);
    // The phone's tap is Nick's confirmation, as the window's one question is; everything Merge checks still applies.
    const said = await deps.actions.answer(job.id, { type: 'MergePr' });
    if (said !== null) return refused(said);
    deps.note(job.id, 'merged the PR from the phone');
    return done();
  }

  if (target === 'project') {
    if (!phoneAllows('project', verb)) return refused(`${verb} isn't allowed from the phone`);
    if (verb === 'start') {
      // `ref` is the project's name, `answerId` the planned item's id. The same Start as the window's and `ctl start`.
      const item = typeof action.answerId === 'string' ? action.answerId.trim() : '';
      if (!item) return refused('start needs the item id');
      const said = await deps.actions.projectStart(ref, item);
      return said === null ? done() : refused(said);
    }
    if (verb === 'add-job') {
      // Plans a job and nothing else: the draft goes to Add a job's code, which starts, changes and skips nothing.
      const draft = addJobDraftOf(action.job);
      if (typeof draft === 'string') return refused(draft);
      const said = deps.actions.addJob(ref, draft);
      // A planned job has no job of its own yet, so its line goes under its project's key (as a skip's does).
      if ('added' in said) {
        deps.note(skipKey(said.project, said.added), `added from NEURO: ${draft.neuroTask?.title ?? ''}`);
        return done();
      }
      const why = refused(said.refused);
      if (said.project !== null) deps.note(`project:${said.project}`, `refused from NEURO (add-job): ${why.reason}`);
      return why;
    }
    if (verb !== 'keep-going') return refused(`${verb} isn't allowed from the phone`);
    if (typeof action.on !== 'boolean') return refused('keep going needs on: true or false');
    const said = deps.actions.keepGoing(ref, action.on);
    return said === null ? done() : refused(said);
  }

  return refused(`${String(target)} isn't something the phone can act on`);
}

/**
 * The add-job action's `job`, checked for shape and turned into Add a job's draft: a repo and a request as text, an
 * optional done when (blank becomes a line naming the NEURO task, as `addPlanned` refuses a blank one), an optional
 * rating (should when missing) and the NEURO task. The rules beyond shape (known repo, free id, task not already added)
 * are `addPlanned`'s. Returns the draft, or why not, naming the field.
 */
function addJobDraftOf(raw: unknown): PlannedDraft | string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'add-job needs a job: { repo, request, neuroTask }';
  const job = raw as Record<string, unknown>;
  for (const field of ['repo', 'request'] as const) {
    const v = job[field];
    if (typeof v !== 'string' || !v.trim()) return `add-job needs a ${field}`;
  }
  if (job.doneWhen !== undefined && job.doneWhen !== null && typeof job.doneWhen !== 'string') return 'add-job: doneWhen should be text';
  if (job.moscow !== undefined && job.moscow !== null && !isMoscow(job.moscow)) return 'add-job: moscow is must, should, could or wont';
  const task = neuroTaskOf(job.neuroTask);
  if (typeof task === 'string') return `add-job: ${task}`;
  const done = typeof job.doneWhen === 'string' ? job.doneWhen.trim() : '';
  return {
    request: String(job.request).trim(),
    repo: String(job.repo).trim(),
    doneWhen: done || `The work in NEURO task "${task.title}" is done.`,
    moscow: isMoscow(job.moscow) ? job.moscow : 'should',
    dependsOn: [],
    neuroTask: task,
  };
}

/** What each verb did, for the job's activity: "approved the prompt from the phone". */
const DID: Record<string, string> = {
  approve: 'approved the prompt',
  deny: 'denied the prompt',
  answer: 'answered the question',
  'plan-ok': 'approved the plan',
  'send-back': 'sent the plan back',
};

function answerWait(wait: PhoneWait, verb: string, note: string, actions: WindowActions): Promise<string | null> | string | null {
  switch (verb) {
    case 'approve':
    case 'deny':
      return wait.approvalId === null ? 'that card has no prompt to answer' : actions.approve(wait.approvalId, verb === 'approve');
    case 'answer':
      return actions.answer(wait.jobId, { type: 'QuestionAnswered', answer: note });
    case 'plan-ok':
      return actions.answer(wait.jobId, { type: 'PlanApproved' });
    case 'send-back':
      return actions.answer(wait.jobId, { type: 'PlanRejected', feedback: note });
    default:
      return `${verb} isn't allowed from the phone`;
  }
}

/** Why a wait the phone answered isn't one there is now. */
function staleWhy(ref: string, deps: PhoneDeps): string {
  if (ref.startsWith('approval-')) return ANSWERED_ON_LAPTOP;
  const [jobId, kind] = ref.split('.');
  const job = deps.jobs().find((j) => j.id === jobId && j.cleared === null);
  if (!job) return `no job ${jobId ?? ref} on the board any more`;
  const again = deps.waits().find((w) => w.jobId === job.id && w.id.split('.')[1]?.startsWith(kind === 'phase-retry' ? 'phase' : (kind ?? '')));
  if (again) return 'the job has moved on: it asked again since, so answer the new card';
  return `${ANSWERED_ON_LAPTOP}, or the job has moved on`;
}
