// What each step's session is told. The instructions are the method plugin's (method/, loaded with --plugin-dir):
// the prompt starts with the step's skill, /work-loop:<step>, and adds only the job's context.

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SizeOverride } from '../core/job.js';
import type { ClaudeStep } from '../core/machine.js';
import { mergeOrder } from '../core/multimethod.js';
import { type Breach, type LimitKind, type SizeLimits, breachesLine, limitsLine } from '../core/size.js';
import { CHEAP_CHECK_LABEL, CHEAP_CHECKS, DRAFT_NOTE, VERDICT_LABEL, VERDICTS } from '../core/triage.js';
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
  /** A triage (src/core/triage.ts): the one ticket to judge. It also gets `investigate`, to search the known repos read-only. */
  triage?: { ticketKey: string } | null;
  /** Set for a planning job: what it plans, from what, and what is there already. */
  planning?: PlanningContext | null;
  /** The worktree has an approved plan.md: fix is told to read it. */
  hasPlan?: boolean;
  /** One line per size limit the engineer carried on past (`carriedOnLines`); told to build, fix, recheck and review only. */
  carriedOn?: string[];
  /** The job is of a project that carries on past size limits (`Job.sizeBypass`): build and fix are told the files and lines limits do not apply from the start. Only where true. */
  sizeBypass?: boolean;
  /** The job's size limits (project, repo, default); understand is told them, as it decides a hand-off itself. */
  limits?: SizeLimits | null;
  /** Set for a job across repos (D41, MR6): its folders, bases and commands per repo. A single-repo job has none, and reads as it always did. */
  multi?: MultiRepoPrompt | null;
  /** Set for Bring up to date on ONE repo of a job across repos (D41, MR7): whose PR it is, and where that repo's worktree is. */
  updateIn?: { repo: string; dir: string; job: string } | null;
}

/** One repo of a multi-repo job as a step is told of it: the folder the step works in for it, its own base commit and its own commands. */
export interface MultiRepoPromptRepo {
  name: string;
  /** The repo's folder for this step: its worktree in the job folder, or the reviewer's copy of it. */
  dir: string;
  baseCommit: string;
  commands: RepoCommands;
  /** The repo that merges before this one (the engineer's order), or null. */
  after: string | null;
  primary: boolean;
}

export interface MultiRepoPrompt {
  /** The step's working folder: the job folder, or the reviewer's own. */
  folder: string;
  /** Every repo, the primary first. */
  repos: MultiRepoPromptRepo[];
  /** For fix and recheck: the repos with open findings (null when the findings aren't known). */
  affected?: string[] | null;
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

/**
 * What build and fix are told from the start when the job's project carries on past size limits (`Job.sizeBypass`): the
 * files and lines limits do not apply to this job's work, any other limit still holds. The measure and the carry-on record
 * after the build are unchanged (the app's `sizeCheck`), so this only says in advance what the app will do anyway.
 */
export const BYPASS_LINE =
  "This job belongs to a project where the engineer carries on past size limits, so the files limit and the lines limit do not apply to this job's work; " +
  'any other size limit still holds (the migration and schema paths, one repo). Do not stop for size.';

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

/** One repo's commands for a multi-repo step, in the form it may run them in, and "not run" for a repo with no test command. */
function repoCommandsLine(r: MultiRepoPromptRepo): string {
  const set = COMMAND_KINDS.flatMap((kind) => (r.commands[kind] ? [`${kind}: \`${r.commands[kind]}\``] : []));
  const notRun = r.commands.test ? '' : ` Its tests are "not run (no test command)": say so for ${r.name}, never for the job.`;
  return set.length === 0
    ? `${r.name} has no commands set in the work-loop app's repos.json.${notRun}`
    : `${r.name}'s commands, each run as \`cd ${r.dir} && <command>\`: ${set.join('; ')}.${notRun}`;
}

/** The merge order as words, "alpha, then beta". Repos are in listed order if the order held a loop (a job never does). */
function orderWords(repos: MultiRepoPromptRepo[]): string {
  return (mergeOrder(repos) ?? repos).map((r) => r.name).join(', then ');
}

const CONTRACT_CHECK =
  'Review every repo\'s diff, then the contracts between them. Each finding carries its repo, as a `Repo: <name>` line. ' +
  'The contract check is required: end `findings.md`, before the `Tests:` lines, with a `## Contract check` section, one list item for each contract one repo changes and another uses ' +
  '(an endpoint, a type, a message, a package version), naming the file and line on both sides and ending `ok` or `mismatch, finding N`. ' +
  'The status is the last words of the item, with nothing after it, even when file:line pairs put colons before it. ' +
  'A mismatch is a finding for the repo that is wrong, with a failing test in that repo. If no contract crosses these repos, say so in one item.';

/**
 * What a step of a job across repos is told instead of the single repo's base commit and commands (D41, MR6): the repos and
 * their folders, the merge order, the command forms the app lets through, "not run" per repo, and for the reviewer both
 * folders and both diff bases and the contract check it must write. Every line is the app's, from the job's own rows.
 */
export function multiRepoLines(step: ClaudeStep, m: MultiRepoPrompt): string[] {
  const reviewer = step === 'review' || step === 'recheck';
  const label = (r: MultiRepoPromptRepo): string => (r.primary ? `${r.name} (primary)` : r.name);
  const diff = (r: MultiRepoPromptRepo): string => `git -C ${r.dir} diff ${r.baseCommit}`;
  const lines = [
    `This job changes ${m.repos.length} repos as one piece of work: ${m.repos.map(label).join(', ')}. They merge in this order, the engineer's, fixed when the plan is approved: ${orderWords(m.repos)}.`,
    ...(reviewer
      ? [
          `Your working folder is ${m.folder}: it holds .work-loop/ and one copy of each repo's committed work, which the app throws away after this step:`,
          ...m.repos.map((r) => `- ${r.name}: ${r.dir}; diff base ${r.baseCommit}, so \`${diff(r)}\``),
        ]
      : [
          `Your working folder is the job folder, ${m.folder}. It holds .work-loop/ (the handover files: read and write them there) and one git worktree per repo, each on the job's branch:`,
          ...m.repos.map((r) => `- ${r.name}: ${r.dir}; base commit ${r.baseCommit}`),
        ]),
    "The command forms that don't raise a card: a repo's own command as `cd <that repo's folder> && <its command>`, and git as `git -C <that repo's folder> <git command>`. " +
      'Any other `cd`, or a path outside these folders, raises a card for the engineer. For this job the rule to run every command from one root without `cd` does not apply.',
    ...m.repos.map(repoCommandsLine),
  ];
  const affected = m.affected ?? null;
  if (step === 'fix') {
    lines.push(
      'This fix starts in a fresh session, with no memory of the build.',
      `Read first: \`.work-loop/findings.md\` (the reviewer's findings, each with its \`Repo:\`), \`.work-loop/done-when.md\`, \`.work-loop/plan.md\` if there is one, and the change so far in each repo: ${m.repos.map((r) => `\`${diff(r)}\``).join(', ')}.`,
      affected !== null && affected.length > 0 && affected.length < m.repos.length
        ? `The open findings are for ${affected.join(', ')}: change only ${affected.length > 1 ? 'those repos' : 'that repo'}, run ${affected.length > 1 ? 'their' : 'its'} commands, and leave the others as they are.`
        : 'Change each repo an open finding is for, and run the commands of each repo you changed.',
    );
  }
  if (step === 'recheck') {
    lines.push(
      affected !== null && affected.length > 0
        ? `Recheck the repos with open findings (${affected.join(', ')}) and the contract check again; the other repos are only read.`
        : 'Recheck every repo with an open finding, and the contract check again.',
    );
  }
  if (reviewer) {
    lines.push(
      CONTRACT_CHECK,
      `Write one \`Tests: <repo>: <command> <result>\` line for each repo (${m.repos.map((r) => r.name).join(', ')}); for a repo with no test command write \`Tests: <repo>: not run (no test command)\`.`,
    );
  }
  return lines;
}

/**
 * A triage's context (src/core/triage.ts): one ticket, one verdict. The step reads and searches only: it changes nothing and
 * sends nothing, and every reply or question it writes is a draft for a person.
 */
function triageLines(ticketKey: string): string[] {
  return [
    `This job is a triage of ${ticketKey} alone. It ends with exactly one verdict in .work-loop/verdict.md, and no other result file: no brief.md, done-when.md, finding.md, handoff.md or found.md.`,
    'Change nothing and send nothing: no code is written, nothing is posted, commented, transitioned or sent to a customer. Any reply or question you write is a draft for a person to send.',
    `The verdicts, exactly one: ${VERDICTS.map((v) => VERDICT_LABEL[v]).join(', ')}. Each has a confidence, high or low, the evidence it rests on and the next step a person takes.`,
    `Do the cheap checks first, in this order, and stop digging once one settles it: ${CHEAP_CHECKS.filter((c) => c !== 'none').map((c) => CHEAP_CHECK_LABEL[c]).join(', ')} (already resolved or fixed; a duplicate by its links or a similar summary; part of a linked cluster; waiting on the customer or a colleague).`,
    `Write verdict.md in the format the skill gives, with a "Cheap check:" line saying which settled it (or none). ${DRAFT_NOTE}.`,
    "For escalate, draft every Tier 3 field as the skill says, put [...] where only a person can fill it, and never say a colleague has agreed: that and the tier change are a person's.",
  ];
}

function commandsLine(commands: RepoCommands): string {
  const set = COMMAND_KINDS.flatMap((kind) => (commands[kind] ? [`${kind}: \`${commands[kind]}\``] : []));
  return set.length === 0
    ? `The repo's commands: none are set for this repo in the work-loop app's repos.json.`
    : `The repo's commands, run from the repo's root: ${set.join('; ')}.`;
}

/**
 * Bring up to date on one repo of a job across repos: its PR conflicts, so only its worktree has a merge to finish. The step's working
 * folder is the job folder, so the two command forms that raise no card are given for that repo, and the others are left alone.
 */
function updateInLines(c: PromptContext, u: { repo: string; dir: string; job: string }): string[] {
  return [
    `This job spans several repos, and only ${u.repo}'s PR conflicts. The merge the app started is in ${u.repo}'s worktree, ${u.dir}: finish it there and touch no other repo.`,
    `Your working folder is the job folder, ${u.job}, which holds .work-loop/ (write update.md there). Run git as \`git -C ${u.dir} <git command>\` and ${u.repo}'s commands as \`cd ${u.dir} && <command>\`; the rule to run every command from one root without \`cd\` does not apply.`,
    `The base commit: ${c.baseCommit}`,
    commandsLine(c.commands),
  ];
}

/**
 * The prompt for one run of a step. `question` is the text of question.md when the run answers it: then
 * `message` is Nick's answer. Otherwise `message` is the app's or Nick's extra input, if any.
 */
export function stepPrompt(step: ClaudeStep, c: PromptContext, message: string | null, question: string | null): string {
  const repoLines = c.planning
    ? planningLines(c.planning)
    : c.updateIn
    ? updateInLines(c, c.updateIn)
    : c.multi
    ? multiRepoLines(step, c.multi)
    : c.investigate
    ? [
        "This job is an investigation: Nick doesn't know the repo yet. There is no repo and no worktree here, only the handover folder.",
        c.investigate.repos.length === 0
          ? 'The repos the app knows: none yet.'
          : `The repos the app knows, to search read-only: ${c.investigate.repos.map((r) => `${r.name} (${r.path})`).join('; ')}.`,
        `GitHub, to search read-only with \`gh search\` (no card): the ${GITHUB_ORGS.join(' and ')} orgs.`,
      ]
    : [`The base commit: ${c.baseCommit}`, commandsLine(c.commands), ...(step === 'fix' ? fixLines(c) : [])];
  const carriedLines = CARRIED_ON_STEPS.includes(step) && c.carriedOn && c.carriedOn.length > 0 ? c.carriedOn : [];
  // A bypass project's build and fix are told the lift before any carry-on is recorded; with one recorded, its lines follow.
  const bypass = c.sizeBypass === true && (step === 'build' || step === 'fix');
  const carried = bypass ? [BYPASS_LINE, ...carriedLines, ...carriedOnGuidance(step)] : carriedLines.length > 0 ? [...carriedLines, ...carriedOnGuidance(step)] : [];
  const sizeLimits = step === 'understand' && c.limits ? [limitsLine(c.limits)] : [];
  const triage = step === 'understand' && c.triage ? triageLines(c.triage.ticketKey) : [];
  const context = [`The request: ${c.request}`, ...(c.ticketKey ? [`The ticket: ${c.ticketKey}`] : []), ...repoLines, ...triage, ...sizeLimits, ...carried];
  const parts = [`/${METHOD_PLUGIN}:${step}`, `The job's context, from the work-loop app:\n${context.join('\n')}`];
  if (question !== null && message !== null) {
    parts.push(`You asked Nick:\n${question.trim()}\n\nNick's answer:\n${message}`);
  } else if (message !== null) {
    parts.push(`Message:\n${message}`);
  }
  return parts.join('\n\n');
}
