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
  const repoLines = c.investigate
    ? [
        "This job is an investigation: Nick doesn't know the repo yet. There is no repo and no worktree here, only the handover folder.",
        c.investigate.repos.length === 0
          ? 'The repos the app knows: none yet.'
          : `The repos the app knows, to search read-only: ${c.investigate.repos.map((r) => `${r.name} (${r.path})`).join('; ')}.`,
        `GitHub, to search read-only with \`gh search\` (no card): the ${GITHUB_ORGS.join(' and ')} orgs.`,
      ]
    : [`The base commit: ${c.baseCommit}`, commandsLine(c.commands)];
  const context = [`The request: ${c.request}`, ...(c.ticketKey ? [`The ticket: ${c.ticketKey}`] : []), ...repoLines];
  const parts = [`/${METHOD_PLUGIN}:${step}`, `The job's context, from the work-loop app:\n${context.join('\n')}`];
  if (question !== null && message !== null) {
    parts.push(`You asked Nick:\n${question.trim()}\n\nNick's answer:\n${message}`);
  } else if (message !== null) {
    parts.push(`Message:\n${message}`);
  }
  return parts.join('\n\n');
}
