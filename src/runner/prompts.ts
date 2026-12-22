// What each step's session is told. The instructions are the method plugin's (method/, loaded with --plugin-dir):
// the prompt starts with the step's skill, /work-loop:<step>, and adds only the job's context.

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SizeOverride } from '../core/job.js';
import type { ClaudeStep } from '../core/machine.js';
import { type Breach, type LimitKind, type SizeLimits, breachesLine, limitsLine } from '../core/size.js';
import { GITHUB_ORGS } from './approvals.js';
import type { RunInit } from './claude.js';
import { COMMAND_KINDS, type RepoCommands, repoKey } from './repos.js';

/** The method plugin's name, from method/.claude-plugin/plugin.json. Its skills are /work-loop:<step>. */
export const METHOD_PLUGIN = 'work-loop';

/** The method plugin's folder in this repo. */
export const METHOD_DIR = fileURLToPath(new URL('../../method', import.meta.url));

export function skillFile(methodDir: string, step: ClaudeStep): string {
  return join(methodDir, 'skills', step, 'SKILL.md');
}

/**
 * Null if the run loaded the method plugin from `methodDir`; otherwise why the step can't go on. Without it, a
 * /work-loop:<step> prompt still runs, as an ordinary session with no method (tested on 2.1.332).
 */
export function methodNotLoaded(init: RunInit, methodDir: string): string | null {
  if (init.plugins.some((p) => p.name === METHOD_PLUGIN && repoKey(p.path) === repoKey(methodDir))) return null;
  const errors = init.pluginErrors.length > 0 ? `: ${init.pluginErrors.join('; ')}` : '';
  return `the method plugin did not load from ${methodDir}${errors}`;
}

export interface PromptContext {
  request: string;
  ticketKey: string | null;
  baseCommit: string;
  commands: RepoCommands;
  /** Set for an investigation: there is no repo yet, and these are the repos it may search. */
  investigate?: { repos: { name: string; path: string }[] } | null;
  /** Set for a planning job: what it plans, from what, and what is there already. */
  planning?: PlanningContext | null;
  /** The worktree has an approved plan.md: fix is told to read it. */
  hasPlan?: boolean;
  /** One line per size limit the engineer carried on past (`carriedOnLines`); told to build, fix, recheck and review only. */
  carriedOn?: string[];
  /** The job's size limits (project, repo, default); understand is told them, as it decides a hand-off itself. */
  limits?: SizeLimits | null;
}

/** An ISO time as "2026-12-17 08:11 UTC": the same wherever the app runs, so a step reads one time. */
function stampOf(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(iso);
  return m ? `${m[1]} ${m[2]} UTC` : iso;
}

/**
 * What a job's later steps are told about each size card the engineer carried on past: which limits, the figures the card
 * showed him, who and when. Understand's hand-off (no measured breaches) says nothing: it has no limits to name. Empty
 * when the job never carried on.
 */
export function carriedOnLines(overrides: readonly SizeOverride[] | undefined | null): string[] {
  return (overrides ?? [])
    .filter((o) => o.breaches.length > 0)
    .map(
      (o) =>
        `The engineer carried on past ${breachesLine(o.breaches, o.after === 'plan')} (what the card showed): ${o.by}, ${stampOf(o.at)}. ` +
        `${limitNamesOf(o.breaches)} to this job's work; any other size limit still holds.`,
    );
}

const LIMIT_NAMES: Record<LimitKind, string> = {
  files: 'the files limit',
  lines: 'the lines limit',
  neverSmall: 'the migration and schema paths limit',
  repos: 'the one-repo limit',
};

/** "The files limit and the lines limit no longer apply" (capitalised): only the kinds the engineer carried on past, which the app lifts. */
function limitNamesOf(breaches: readonly Breach[]): string {
  const names = [...new Set(breaches.map((b) => LIMIT_NAMES[b.limit]))];
  const joined = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? '');
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)} no longer ${names.length > 1 ? 'apply' : 'applies'}`;
}

/** The steps that are told a job carried on: the ones that make or check the change. */
const CARRIED_ON_STEPS: readonly ClaudeStep[] = ['build', 'fix', 'recheck', 'review'];

/** What each of those steps is told on top of the carry-on lines. */
function carriedOnGuidance(step: ClaudeStep): string[] {
  if (step === 'fix') {
    return [
      'So the limit no longer stops a justified fix: fix each open finding, even if that takes the diff past a limit named above (a limit not named still holds). ' +
        'Fix only the findings and nothing else: no refactoring of adjacent code, and never split the work or leave pieces out to get under any limit. ' +
        'If the diff grows well beyond what the card showed, the app asks the engineer again.',
    ];
  }
  if (step === 'build') {
    return ['Build what the brief asks for, as small as it can be done: never split the work or leave pieces out to get under any limit.'];
  }
  return ['Check every file in the diff, including the extra ones, as for any change.'];
}

/**
 * Fix starts in a fresh session, never the build's: it is briefed with what it needs and nothing else. The request is
 * already in the context; the brief and the build's history are left out.
 */
export function fixLines(c: PromptContext): string[] {
  const read = ['`.work-loop/findings.md` (the reviewer\'s findings)', '`.work-loop/done-when.md`', ...(c.hasPlan ? ['`.work-loop/plan.md` (the approved plan)'] : [])];
  return [
    'This fix starts in a fresh session, with no memory of the build.',
    `Read first: ${read.join(', ')}, and the change so far: \`git diff ${c.baseCommit}\`.`,
  ];
}

export interface PlanningContext {
  project: string;
  /** The brief's full path. */
  brief: string;
  /** The project as it stands, or null for a new one. */
  existing: { goal: string; phases: { name: string; jobs: { id: string; repo: string; state: string }[] }[] } | null;
  /** The repos in repos.json. */
  repos: { name: string; path: string }[];
}

function planningLines(p: PlanningContext): string[] {
  const lines = [
    "This job plans one phase of a project. There is no repo and no worktree here, only the handover folder: change no repo.",
    p.existing === null
      ? `The project: ${p.project}. It is new: give it a goal in plan.md's json block.`
      : `The project: ${p.project}, which exists. Its goal: ${p.existing.goal}`,
  ];
  // A project made by New project has no phase until its first is approved: this plan is that first phase.
  if (p.existing !== null && p.existing.phases.length === 0) lines.push('It has no phase yet: this is its first. Its goal is set, so plan.md needs none.');
  else if (p.existing !== null) {
    lines.push("Its planned jobs so far, by phase (new ids mustn't reuse these; new jobs may depend on them):");
    for (const phase of p.existing.phases) {
      lines.push(`- ${phase.name}: ${phase.jobs.map((j) => `${j.id} (${j.repo}, ${j.state})`).join('; ')}`);
    }
  }
  lines.push(`The brief: ${p.brief}`);
  lines.push(
    p.repos.length === 0
      ? 'The repos the app knows (repos.json): none yet. A job on any repo needs an add-repo step first.'
      : `The repos the app knows (repos.json), to read and to name jobs' repos: ${p.repos.map((r) => `${r.name} (${r.path})`).join('; ')}. A job on any other repo needs an add-repo step first.`,
  );
  return lines;
}

function commandsLine(commands: RepoCommands): string {
  const set = COMMAND_KINDS.flatMap((kind) => (commands[kind] ? [`${kind}: \`${commands[kind]}\``] : []));
  return set.length === 0
    ? `The repo's commands: none are set for this repo in the work-loop app's repos.json.`
    : `The repo's commands, run from the repo's root: ${set.join('; ')}.`;
}

/**
 * The prompt for one run of a step. `question` is the text of question.md when the run answers it: then
 * `message` is Nick's answer. Otherwise `message` is the app's or Nick's extra input, if any.
 */
export function stepPrompt(step: ClaudeStep, c: PromptContext, message: string | null, question: string | null): string {
  const repoLines = c.planning
    ? planningLines(c.planning)
    : c.investigate
    ? [
        "This job is an investigation: Nick doesn't know the repo yet. There is no repo and no worktree here, only the handover folder.",
        c.investigate.repos.length === 0
          ? 'The repos the app knows: none yet.'
          : `The repos the app knows, to search read-only: ${c.investigate.repos.map((r) => `${r.name} (${r.path})`).join('; ')}.`,
        `GitHub, to search read-only with \`gh search\` (no card): the ${GITHUB_ORGS.join(' and ')} orgs.`,
      ]
    : [`The base commit: ${c.baseCommit}`, commandsLine(c.commands), ...(step === 'fix' ? fixLines(c) : [])];
  const carried = CARRIED_ON_STEPS.includes(step) && c.carriedOn && c.carriedOn.length > 0 ? [...c.carriedOn, ...carriedOnGuidance(step)] : [];
  const sizeLimits = step === 'understand' && c.limits ? [limitsLine(c.limits)] : [];
  const context = [`The request: ${c.request}`, ...(c.ticketKey ? [`The ticket: ${c.ticketKey}`] : []), ...repoLines, ...sizeLimits, ...carried];
  const parts = [`/${METHOD_PLUGIN}:${step}`, `The job's context, from the work-loop app:\n${context.join('\n')}`];
  if (question !== null && message !== null) {
    parts.push(`You asked Nick:\n${question.trim()}\n\nNick's answer:\n${message}`);
  } else if (message !== null) {
    parts.push(`Message:\n${message}`);
  }
  return parts.join('\n\n');
}
