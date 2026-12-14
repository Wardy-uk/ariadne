// What each step's session is told. The instructions are the method plugin's (method/, loaded with --plugin-dir):
// the prompt starts with the step's skill, /work-loop:<step>, and adds only the job's context.

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClaudeStep } from '../core/machine.js';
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
  const context = [`The request: ${c.request}`, ...(c.ticketKey ? [`The ticket: ${c.ticketKey}`] : []), ...repoLines];
  const parts = [`/${METHOD_PLUGIN}:${step}`, `The job's context, from the work-loop app:\n${context.join('\n')}`];
  if (question !== null && message !== null) {
    parts.push(`You asked Nick:\n${question.trim()}\n\nNick's answer:\n${message}`);
  } else if (message !== null) {
    parts.push(`Message:\n${message}`);
  }
  return parts.join('\n\n');
}
