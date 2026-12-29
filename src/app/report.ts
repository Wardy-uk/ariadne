// The report ARIADNE sends NEURO (N1's agents board, `POST /api/agents/ariadne/report`), and the waits the phone may
// answer. Pure, beside board.ts: the caller passes the jobs, their runs, the projects and the clock.
//
// Only titles, states, waits and links leave the laptop: never a job's request, a handover file, a step's output, an
// approval's command, a path or a project's goal. Every string is cut to N1's limit and scrubbed of anything that looks
// like a secret, because N1 refuses a report whole on any breach (`checkReport` is a copy of its rules, run before each
// send). What waits on Nick comes only from `waitItems`, so `waitsOnYou` stays the one rule.

import type { GoalsView } from '../core/goals.js';
import type { Job } from '../core/job.js';
import { type ProjectView, currentPhase, openProjectsOf } from '../core/project.js';
import { maskSecrets } from '../core/secrets.js';
import { cutToLine, plannedTitle } from '../core/title.js';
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
  /** The goals list (NEURO's G3 contract): at most 50, each `doneWhen` at most 300 and `name` at most `short`. */
  goals: 50,
  doneWhen: 300,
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

/**
 * One goal as NEURO's G3 contract has it (every key present). `next` is the first offered job on the goal's route, by
 * `<project>/<id>` and the title the project line already sends; a job the goal names that doesn't exist counts in `total`
 * and never in `merged` (so the goal can't look finished) and is never the next.
 */
export interface ReportGoal {
  name: string;
  doneWhen: string;
  /** ARIADNE's own order, from 1 (a confirmed goal is left out, so ranks may skip). */
  rank: number;
  merged: number;
  total: number;
  next: { id: string; title: string } | null;
  waiting: number;
  /** All merged and not yet confirmed by Nick. */
  awaitingConfirmation: boolean;
}

export interface Report {
  copy: Copy;
  jobs: ReportJob[];
  waits: ReportWait[];
  projects: ReportProject[];
  /** Every repo name ARIADNE knows, sorted: names only, never a path or anything of a repo's content. */
  repos: string[];
  /** ARIADNE's goals in rank order, read from the goals folder each time; `[]` with none. A confirmed goal is not sent. */
  goals: ReportGoal[];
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
  if (job.kind === 'triage') return 'Triage (no title yet)';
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
  /** The goals as they stand now (`goalsOf`, notes read fresh). None given, or null, sends `goals: []`. */
  goals?: GoalsView | null;
}

/** A job id half as NEURO's `ID_RE` takes it: anything outside it becomes `-`, cut to 64; null when nothing is left. */
function idHalf(text: string): string | null {
  const half = text.replace(/[^\w.:-]/g, '-').slice(0, 64);
  return half.replace(/-/g, '') === '' ? null : half;
}

/**
 * The goals, as the contract has them: in rank order, a goal Nick has confirmed left out, names unique (a repeat gets its
 * id after it) and at most `LIMITS.goals`. `next`'s title is the one `nextOffered` sends for that job, so no job text goes
 * that the report doesn't already carry. A goal whose figures the contract would refuse (no route) is left out, never the report.
 */
function goalsOf(view: GoalsView | null | undefined, projects: ProjectView[]): ReportGoal[] {
  if (!view) return [];
  const titleOf = (project: string, id: string): string | null => {
    const found = projects.find((p) => p.name.toLowerCase() === project.toLowerCase());
    const row = found?.phases.flatMap((ph) => ph.jobs).find((j) => j.id === id);
    return row ? plannedTitle(row) : null;
  };
  const names = new Set<string>();
  const out: ReportGoal[] = [];
  view.ranked.forEach((goal, i) => {
    const s = view.summaries[i];
    if (!s || s.state === 'confirmed' || s.total < 1) return;
    let name = fit(goal.name, LIMITS.short, goal.id);
    if (names.has(name)) name = fit(`${goal.name} (${goal.id})`, LIMITS.short, goal.id);
    if (names.has(name)) return;
    names.add(name);
    const project = s.next ? idHalf(s.next.project) : null;
    const id = s.next ? idHalf(s.next.id) : null;
    const title = s.next ? titleOf(s.next.project, s.next.id) : null;
    out.push({
      name,
      doneWhen: fit(goal.doneWhen, LIMITS.doneWhen, 'No done-when written yet'),
      rank: i + 1,
      merged: Math.min(s.merged, s.total),
      total: s.total,
      next: s.next && project && id ? { id: `${project}/${id}`, title: fit(title ?? s.next.id, LIMITS.title) } : null,
      waiting: s.waiting,
      awaitingConfirmation: s.state === 'all-merged',
    });
  });
  return out.slice(0, LIMITS.goals);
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
  const ended = job.outcome ? (job.outcome.kind === 'answer' ? 'Answered' : job.outcome.kind === 'verdict' ? 'Triaged' : 'Handed off') : null;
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
export function reportOf({ copy, jobs, runsOf, projects, repos = [], goals = null }: ReportInput): Report {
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
    goals: goalsOf(goals, projects),
  };
}

// ── N1's rules, copied (agents-board.js validateReport), so a report it would refuse is never sent ──

const KEYS = {
  report: ['copy', 'jobs', 'waits', 'projects', 'repos', 'goals'],
  copy: ['id', 'name'],
  job: ['id', 'title', 'stage', 'step', 'stepSince', 'prUrl', 'paused'],
  wait: ['id', 'jobId', 'kind', 'question', 'answers'],
  answer: ['id', 'label', 'note'],
  project: ['name', 'phase', 'merged', 'total', 'nextOffered', 'keepGoing', 'repos'],
  goal: ['name', 'doneWhen', 'rank', 'merged', 'total', 'next', 'waiting', 'awaitingConfirmation'],
  next: ['id', 'title'],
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
    const goalNames = new Set<string>();
    const goalRanks = new Set<number>();
    list(r.goals, LIMITS.goals, 'goals').forEach((v, i) => {
      const at = `goals[${i}]`;
      const g = keysExactly(v, KEYS.goal, at);
      str(g.name, LIMITS.short, `${at}.name`);
      str(g.doneWhen, LIMITS.doneWhen, `${at}.doneWhen`);
      const rank = g.rank;
      if (typeof rank !== 'number' || !Number.isInteger(rank) || rank < 1 || rank > 10000) no(`${at}.rank must be a whole number from 1`);
      for (const k of ['merged', 'total', 'waiting'] as const) {
        const n = g[k];
        if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 10000) no(`${at}.${k} must be a whole number from 0`);
      }
      if ((g.total as number) < 1) no(`${at}.total must be at least 1`);
      if ((g.merged as number) > (g.total as number)) no(`${at}: merged is more than total`);
      if (g.next !== null) {
        const n = keysExactly(g.next, KEYS.next, `${at}.next`);
        const parts = typeof n.id === 'string' ? n.id.split('/') : [];
        if (parts.length < 1 || parts.length > 2 || parts.some((p) => !ID_RULE.test(p))) no(`${at}.next.id must be a job id, or <project>/<id>`);
        str(n.title, LIMITS.title, `${at}.next.title`);
      }
      if (typeof g.awaitingConfirmation !== 'boolean') no(`${at}.awaitingConfirmation must be true or false`);
      if (g.awaitingConfirmation && g.merged !== g.total) no(`${at}.awaitingConfirmation is true but merged is not total`);
      if (goalNames.has(g.name as string)) no(`${at}.name ${String(g.name)} appears twice`);
      if (goalRanks.has(rank as number)) no(`${at}.rank ${String(rank)} appears twice`);
      goalNames.add(g.name as string);
      goalRanks.add(rank as number);
    });
    return null;
  } catch (err) {
    if (err instanceof Refused) return err.message;
    throw err;
  }
}
