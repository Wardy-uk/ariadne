// The report ARIADNE sends NEURO (N1's agents board, `POST /api/agents/ariadne/report`), and the waits the phone may
// answer. Pure, beside board.ts: the caller passes the jobs, their runs, the projects and the clock.
//
// Only titles, states, waits and links leave the laptop: never a job's request, a handover file, a step's output, an
// approval's command, a path or a project's goal. Every string is cut to N1's limit and scrubbed of anything that looks
// like a secret, because N1 refuses a report whole on any breach (`checkReport` is a copy of its rules, run before each
// send). What waits on Nick comes only from `waitItems`, so `waitsOnYou` stays the one rule.

import type { Job } from '../core/job.js';
import { type ProjectView, currentPhase, openProjectsOf } from '../core/project.js';
import { maskSecrets } from '../core/secrets.js';
import { cutToLine } from '../core/title.js';
import type { StepRun } from '../store/store.js';
import { COLUMNS, STEP_NAMES, type WaitItem, repoName, waitItems, waitLabel } from './board.js';
import { projectLineOf } from './projectLine.js';

/** N1's limits (agents-board.js `MAX`), and its id rule. */
export const LIMITS = {
  jobs: 200,
  waits: 50,
  projects: 50,
  answers: 8,
  title: 120,
  question: 300,
  label: 60,
  short: 60,
  phase: 120,
  url: 500,
  reason: 300,
  /** The picker's repo names: per open project, and every repo ARIADNE knows (NEURO's `validateReport` must take these). */
  projectRepos: 50,
  repos: 100,
} as const;
export const ID_RULE = /^[\w.:-]{1,64}$/;
/** What N1 takes as an action's `ref` (a wait id, job id or project name): at most 60 characters. */
export const REF_MAX = 60;

/** Which copy of ARIADNE reports: stable, so NEURO keeps one board per installed copy. */
export interface Copy {
  id: string;
  name: string;
}

export interface ReportJob {
  id: string;
  title: string;
  stage: string;
  step: string | null;
  stepSince: string | null;
  prUrl: string | null;
  paused: boolean;
}

export interface ReportAnswer {
  id: string;
  label: string;
  note: boolean;
}

export type WaitKind = 'yes-no' | 'plan' | 'choice' | 'text';

export interface ReportWait {
  id: string;
  jobId: string | null;
  kind: WaitKind;
  question: string;
  answers: ReportAnswer[];
}

export interface ReportProject {
  name: string;
  phase: string | null;
  merged: number;
  total: number;
  nextOffered: string | null;
  keepGoing: boolean;
  /** The repo names this open project's jobs use (names only), for the add-job picker; `[]` for a closed project. */
  repos: string[];
}

export interface Report {
  copy: Copy;
  jobs: ReportJob[];
  waits: ReportWait[];
  projects: ReportProject[];
  /** Every repo name ARIADNE knows, sorted: names only, never a path or anything of a repo's content. */
  repos: string[];
}

/**
 * A wait the phone may answer, and what answering it does. `approval`: a permission prompt, by its card id; `question`:
 * the step's question; `plan`: the plan, or a planning job's phase plan.
 */
export interface PhoneWait extends ReportWait {
  jobId: string;
  does: 'approval' | 'question' | 'plan';
  /** The approval card's id, for `approval`. */
  approvalId: string | null;
}

const YES_NO: ReportAnswer[] = [
  { id: 'approve', label: 'Yes', note: false },
  { id: 'deny', label: 'No', note: false },
];
const PLAN: ReportAnswer[] = [
  { id: 'plan-ok', label: 'OK', note: false },
  { id: 'send-back', label: 'Send it back', note: true },
];
const TEXT: ReportAnswer[] = [{ id: 'answer', label: 'Answer', note: true }];

/**
 * The text with anything that looks like a key, token or password replaced by `[hidden]`: the patterns are
 * `src/core/secrets.ts`'s, shared with feedback's `[removed]`.
 */
export function scrub(text: string): string {
  return maskSecrets(text, '[hidden]').text;
}

/** One line, scrubbed, cut at a word to at most `max` characters with `…`; `fallback` when nothing is left. */
export function fit(text: string, max: number, fallback = '—'): string {
  const line = cutToLine(scrub(text).replace(/\s+/g, ' '), max);
  return line || fallback;
}

/** A link N1 takes: http(s), at most 500 characters, scrubbed of nothing (a link is sent whole or not at all). */
export function linkOf(url: string | null): string | null {
  if (url === null || url.length > LIMITS.url || scrub(url) !== url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/** A short name for a job with no title yet, made from nothing Nick typed: the request is never sent. */
function titleOf(job: Job): string {
  if (job.title) return fit(job.title, LIMITS.title);
  if (job.ticketKey) return fit(job.ticketKey, LIMITS.title);
  if (job.kind === 'plan-phase') return fit(`Plan a phase of ${job.planning?.project ?? 'a project'}`, LIMITS.title);
  if (job.kind === 'investigate') return 'Investigation (no title yet)';
  return fit(`New job in ${repoName(job.repoPath)} (no title yet)`, LIMITS.title);
}

/** The wait's id on the phone: `approval-<card id>`, or `<job>.<kind>.<step runs so far>`, so a re-ask is a new wait. */
function waitIdOf(job: Job, item: WaitItem, runs: number): string | null {
  const id =
    item.kind === 'approval'
      ? `approval-${item.approval.id}`
      : item.kind === 'question'
        ? `${job.id}.question.${runs}`
        : item.kind === 'approve-plan'
          ? `${job.id}.plan.${runs}`
          : item.kind === 'approve-phase'
            ? `${job.id}.${item.state === 'failed' ? 'phase-retry' : 'phase'}.${runs}`
            : null;
  return id !== null && ID_RULE.test(id) && id.length <= REF_MAX ? id : null;
}

/** The phone's version of one wait, or null for a wait only the laptop answers. */
function phoneWaitOf(job: Job, item: WaitItem, runs: number): PhoneWait | null {
  const id = waitIdOf(job, item, runs);
  if (id === null) return null;
  switch (item.kind) {
    case 'approval': {
      // As the window's card words it (ApprovalCard): the check's plain question, never the command itself.
      const a = item.approval;
      const asked = a.verdict?.question ?? (a.tool === 'Bash' ? "Let this step run a command it isn't cleared for?" : `Let this step use ${a.tool}?`);
      return { id, jobId: job.id, kind: 'yes-no', question: fit(asked, LIMITS.question), answers: YES_NO, does: 'approval', approvalId: a.id };
    }
    case 'question':
      // The step's own question to Nick: the one handover line the phone needs, to answer it.
      return { id, jobId: job.id, kind: 'text', question: fit(item.text, LIMITS.question), answers: TEXT, does: 'question', approvalId: null };
    case 'approve-plan':
      return { id, jobId: job.id, kind: 'plan', question: 'Approve the plan? (read it on the laptop)', answers: PLAN, does: 'plan', approvalId: null };
    case 'approve-phase':
      if (item.state === 'adding') return null;
      return {
        id,
        jobId: job.id,
        kind: 'plan',
        question: fit(
          item.state === 'failed'
            ? `Adding the phase to ${job.planning?.project ?? 'the project'} failed: OK tries again.`
            : `Approve the phase plan for ${job.planning?.project ?? 'the project'}?`,
          LIMITS.question,
        ),
        answers: PLAN,
        does: 'plan',
        approvalId: null,
      };
    default:
      return null;
  }
}

/** Every wait the phone may answer now, across the jobs, through `waitItems`. The stale check reads this. */
export function currentWaits(jobs: Job[], runCount: (jobId: string) => number): PhoneWait[] {
  return jobs.flatMap((job) => {
    const runs = runCount(job.id);
    return waitItems(job).flatMap((item) => phoneWaitOf(job, item, runs) ?? []);
  });
}

/** The waits only the laptop answers, in a line for the job's step: "Jira write: on the laptop". */
function laptopLine(job: Job, runs: number): string | null {
  const only = waitItems(job).find((item) => phoneWaitOf(job, item, runs) === null);
  if (!only) return null;
  return fit(`${waitLabel(only).replace(/^Waiting on you: /, '')}: on the laptop`, LIMITS.short);
}

export interface ReportInput {
  copy: Copy;
  jobs: Job[];
  /** A job's step runs, oldest first (`store.runsFor`). */
  runsOf: (jobId: string) => StepRun[];
  projects: ProjectView[];
  /** The names of the repos ARIADNE knows (repos.json), nothing else about them. None given is none known. */
  repos?: string[];
}

/**
 * Repo names as the picker offers them: each a name an action could carry back, so one longer than N1 takes or holding a
 * secret-looking run is left out (cutting it would offer a name that no repo has). Sorted, unique (case ignored), at most `max`.
 */
function repoNamesOf(names: string[], max: number): string[] {
  const seen = new Map<string, string>();
  for (const raw of names) {
    const name = raw.trim();
    if (!name || name.length > LIMITS.short || scrub(name) !== name || seen.has(name.toLowerCase())) continue;
    seen.set(name.toLowerCase(), name);
  }
  return [...seen.values()].sort((a, b) => a.localeCompare(b)).slice(0, max);
}

function jobOf(job: Job, runs: StepRun[]): ReportJob {
  const running = job.running ? runs.filter((r) => r.endedAt === null).sort((a, b) => b.id - a.id)[0] : undefined;
  const ended = job.outcome ? (job.outcome.kind === 'answer' ? 'Answered' : 'Handed off') : null;
  const step = laptopLine(job, runs.length) ?? ended ?? (job.step ? STEP_NAMES[job.step] : null);
  return {
    id: job.id,
    title: titleOf(job),
    stage: fit(COLUMNS.find((c) => c.stage === job.stage)?.label ?? job.stage, LIMITS.short),
    step: step === null ? null : fit(step, LIMITS.short),
    stepSince: running?.startedAt ?? job.stageSince,
    prUrl: linkOf(job.prUrl),
    // D2's Pause hasn't landed: nothing in ARIADNE pauses a job yet.
    paused: false,
  };
}

function projectOf(view: ProjectView, jobs: Job[]): ReportProject | null {
  const name = view.name.trim();
  // A project is acted on by its name: one longer than N1 takes (or holding a secret-looking run) is left out.
  if (!name || name.length > LIMITS.short || scrub(name) !== name) return null;
  const phase = currentPhase(view);
  const next = projectLineOf(view, jobs).next;
  return {
    name,
    phase: phase ? fit(phase.name, LIMITS.phase) : null,
    merged: phase ? Math.min(phase.merged, phase.total) : 0,
    total: phase ? phase.total : 0,
    nextOffered: next ? fit(next.title, LIMITS.title) : null,
    keepGoing: view.keepGoing,
    // Only an open project takes a new job, so only it offers its repos.
    repos: openProjectsOf([view]).length > 0 ? repoNamesOf(view.phases.flatMap((ph) => ph.jobs.map((j) => j.repo)), LIMITS.projectRepos) : [],
  };
}

/** The report: N1's exact shape, cut and scrubbed. Jobs waiting on Nick first, then the newest; cleared jobs never. */
export function reportOf({ copy, jobs, runsOf, projects, repos = [] }: ReportInput): Report {
  const live = jobs
    .filter((j) => j.cleared === null && ID_RULE.test(j.id))
    .sort((a, b) => Number(waitItems(b).length > 0) - Number(waitItems(a).length > 0) || b.createdAt.localeCompare(a.createdAt))
    .slice(0, LIMITS.jobs);
  const runs = new Map(live.map((j) => [j.id, runsOf(j.id)]));
  const runsFor = (id: string): StepRun[] => runs.get(id) ?? [];
  const waits = currentWaits(live, (id) => runsFor(id).length)
    .slice(0, LIMITS.waits)
    .map(({ id, jobId, kind, question, answers }) => ({ id, jobId, kind, question, answers: answers.map((a) => ({ ...a })) }));
  const names = new Set<string>();
  const projectRows = projects.flatMap((p) => {
    const row = projectOf(p, jobs);
    if (row === null || names.has(row.name)) return [];
    names.add(row.name);
    return [row];
  });
  return {
    copy: { id: copy.id, name: fit(copy.name, LIMITS.short, copy.id) },
    jobs: live.map((j) => jobOf(j, runsFor(j.id))),
    waits,
    projects: projectRows.slice(0, LIMITS.projects),
    repos: repoNamesOf(repos, LIMITS.repos),
  };
}

// ── N1's rules, copied (agents-board.js validateReport), so a report it would refuse is never sent ──

const KEYS = {
  report: ['copy', 'jobs', 'waits', 'projects', 'repos'],
  copy: ['id', 'name'],
  job: ['id', 'title', 'stage', 'step', 'stepSince', 'prUrl', 'paused'],
  wait: ['id', 'jobId', 'kind', 'question', 'answers'],
  answer: ['id', 'label', 'note'],
  project: ['name', 'phase', 'merged', 'total', 'nextOffered', 'keepGoing', 'repos'],
} as const;

class Refused extends Error {}
const no = (why: string): never => {
  throw new Refused(why);
};
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function keysExactly(o: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  if (!isObj(o)) return no(`${what} must be an object`);
  for (const k of Object.keys(o)) if (!keys.includes(k)) no(`${what} has a field outside the contract: ${k}`);
  for (const k of keys) if (!(k in o)) no(`${what} is missing ${k}`);
  return o;
}
function str(v: unknown, max: number, what: string, nullable = false): void {
  if (v === null && nullable) return;
  if (typeof v !== 'string' || !v.trim()) no(`${what} must be a non-empty string`);
  if ((v as string).length > max) no(`${what} is longer than ${max} characters`);
}
function idOk(v: unknown, what: string): void {
  if (typeof v !== 'string' || !ID_RULE.test(v)) no(`${what} must match ${ID_RULE}`);
}
function list(v: unknown, max: number, what: string): unknown[] {
  if (!Array.isArray(v)) return no(`${what} must be an array`);
  if (v.length > max) no(`${what} holds more than ${max}`);
  return v;
}

/** A list of repo names: each a non-empty string of at most `LIMITS.short` characters. */
function repoNames(v: unknown, max: number, what: string): void {
  list(v, max, what).forEach((name, i) => str(name, LIMITS.short, `${what}[${i}]`));
}

/** Null when N1 would take the report, else why not (the first breach it would find). */
export function checkReport(report: unknown): string | null {
  try {
    const r = keysExactly(report, KEYS.report, 'the report');
    const copy = keysExactly(r.copy, KEYS.copy, 'copy');
    idOk(copy.id, 'copy.id');
    str(copy.name, LIMITS.short, 'copy.name');
    const jobIds = new Set<string>();
    list(r.jobs, LIMITS.jobs, 'jobs').forEach((v, i) => {
      const j = keysExactly(v, KEYS.job, `jobs[${i}]`);
      idOk(j.id, `jobs[${i}].id`);
      str(j.title, LIMITS.title, `jobs[${i}].title`);
      str(j.stage, LIMITS.short, `jobs[${i}].stage`);
      str(j.step, LIMITS.short, `jobs[${i}].step`, true);
      if (j.stepSince !== null && (typeof j.stepSince !== 'string' || j.stepSince.length > 40 || Number.isNaN(Date.parse(j.stepSince)))) {
        no(`jobs[${i}].stepSince must be a date-time or null`);
      }
      if (j.prUrl !== null && linkOf(typeof j.prUrl === 'string' ? j.prUrl : null) === null) no(`jobs[${i}].prUrl must be an http(s) link`);
      if (typeof j.paused !== 'boolean') no(`jobs[${i}].paused must be true or false`);
      if (jobIds.has(j.id as string)) no(`job id ${String(j.id)} appears twice`);
      jobIds.add(j.id as string);
    });
    const waitIds = new Set<string>();
    list(r.waits, LIMITS.waits, 'waits').forEach((v, i) => {
      const w = keysExactly(v, KEYS.wait, `waits[${i}]`);
      if (!['yes-no', 'plan', 'choice', 'text'].includes(w.kind as string)) no(`waits[${i}].kind is not one N1 knows`);
      if (w.jobId !== null) {
        idOk(w.jobId, `waits[${i}].jobId`);
        if (!jobIds.has(w.jobId as string)) no(`waits[${i}].jobId is not one of the report's jobs`);
      }
      const answers = list(w.answers, LIMITS.answers, `waits[${i}].answers`).map((a, k) => {
        const x = keysExactly(a, KEYS.answer, `waits[${i}].answers[${k}]`);
        idOk(x.id, `waits[${i}].answers[${k}].id`);
        str(x.label, LIMITS.label, `waits[${i}].answers[${k}].label`);
        if (typeof x.note !== 'boolean') no(`waits[${i}].answers[${k}].note must be true or false`);
        return x as unknown as ReportAnswer;
      });
      if (new Set(answers.map((a) => a.id)).size !== answers.length) no(`waits[${i}] has an answer id twice`);
      const ids = answers
        .map((a) => a.id)
        .sort()
        .join(',');
      const noteOf = (id: string): boolean | undefined => answers.find((a) => a.id === id)?.note;
      if (w.kind === 'yes-no' && (ids !== 'approve,deny' || answers.some((a) => a.note))) no(`waits[${i}]: a yes-no wait has exactly approve and deny, no note`);
      if (w.kind === 'plan' && (ids !== 'plan-ok,send-back' || noteOf('send-back') !== true || noteOf('plan-ok') !== false)) {
        no(`waits[${i}]: a plan wait has exactly plan-ok (no note) and send-back (note)`);
      }
      if (w.kind === 'choice' && answers.length < 2) no(`waits[${i}]: a choice wait offers at least two answers`);
      if (w.kind === 'text' && !answers.some((a) => a.note)) no(`waits[${i}]: a text wait has an answer with a note`);
      idOk(w.id, `waits[${i}].id`);
      str(w.question, LIMITS.question, `waits[${i}].question`);
      if (waitIds.has(w.id as string)) no(`wait id ${String(w.id)} appears twice`);
      waitIds.add(w.id as string);
    });
    const names = new Set<string>();
    list(r.projects, LIMITS.projects, 'projects').forEach((v, i) => {
      const p = keysExactly(v, KEYS.project, `projects[${i}]`);
      str(p.name, LIMITS.short, `projects[${i}].name`);
      str(p.phase, LIMITS.phase, `projects[${i}].phase`, true);
      for (const k of ['merged', 'total'] as const) {
        const n = p[k];
        if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 10000) no(`projects[${i}].${k} must be a whole number from 0`);
      }
      if ((p.merged as number) > (p.total as number)) no(`projects[${i}]: merged is more than total`);
      str(p.nextOffered, LIMITS.title, `projects[${i}].nextOffered`, true);
      if (typeof p.keepGoing !== 'boolean') no(`projects[${i}].keepGoing must be true or false`);
      repoNames(p.repos, LIMITS.projectRepos, `projects[${i}].repos`);
      if (names.has(p.name as string)) no(`project ${String(p.name)} appears twice`);
      names.add(p.name as string);
    });
    repoNames(r.repos, LIMITS.repos, 'repos');
    return null;
  } catch (err) {
    if (err instanceof Refused) return err.message;
    throw err;
  }
}
