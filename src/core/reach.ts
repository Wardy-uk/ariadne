// Who may do what from where: the ONE rule table. ctl and the MCP server (through the control endpoint, control.ts),
// the phone's actions (app/phone.ts), the in-app chat and SAiM's reads all read it, so there is no second set of rules. Pure.
//
// Places: `laptop` is Nick typing `npm run ctl` on his own machine; `mcp` is his interactive Claude Code session through
// the ARIADNE MCP server (src/mcp.ts); `chat` is the in-app chat (D39), which only ever reads; `phone` is an action
// queued in NEURO (N2); `saim` is a read SAiM asked of NEURO and ARIADNE collected (runner/saimreads.ts): a tool NAME and
// arguments from NEURO, never a command line, run in-process as tier `read`. It has exactly the read rows `mcp` has and
// no other row (`test/core/reach.test.ts` holds that). A job's own session is no place at all: the control endpoint refuses every call from one
// (`JOB_SESSION_VAR`, whatever the row says).
//
// Tiers: `read` changes nothing and presses no card; `plan` changes the backlog or the settings files, never a job;
// `act` presses a card or starts work. The MCP server's tools are named by tier (read_…, plan_…, act_…) and each call
// says its tier, which must match the row the command's verb maps to, so a read tool can never press anything.

export const PLACES = ['laptop', 'mcp', 'chat', 'phone', 'saim'] as const;
export type Place = (typeof PLACES)[number];
export const TIERS = ['read', 'plan', 'act'] as const;
export type Tier = (typeof TIERS)[number];

export interface Rule {
  tier: Tier;
  /** What the row allows, in words. */
  what: string;
  from: readonly Place[];
}

const L = ['laptop'] as const;
const LM = ['laptop', 'mcp'] as const;
// The rows SAiM may read: every read row `mcp` has (the chat's too), and nothing that plans or presses.
const LMCS = ['laptop', 'mcp', 'chat', 'saim'] as const;
const LMP = ['laptop', 'mcp', 'phone'] as const;

/**
 * The table. The phone's rows are N2's as built, unchanged: it may answer a prompt, a question or a plan, merge, start a
 * planned job (never Start anyway), plan a job and switch keep going; never a new job, Restart now, a deploy, a size
 * decision, a cancel or a clear (deleting). The chat reads and nothing else.
 */
export const RULES = {
  // read
  'read-jobs': { tier: 'read', what: 'list the jobs', from: LMCS },
  'read-job': { tier: 'read', what: "one job's steps, waits and activity", from: LMCS },
  'read-runs': { tier: 'read', what: "a job's Claude runs", from: LMCS },
  'read-waits': { tier: 'read', what: 'the cards waiting on you, with their allowed answers', from: LMCS },
  'read-projects': { tier: 'read', what: 'the projects and their planned items', from: LMCS },
  'read-queue': { tier: 'read', what: 'the queued starts', from: LMCS },
  'read-goals': { tier: 'read', what: 'the goals', from: LMCS },
  'read-file': { tier: 'read', what: "a job's handover file (brief, plan, findings, hand-off…)", from: LMCS },
  'read-config': { tier: 'read', what: 'repos.json or feedback.json, key-like fields left out', from: LMCS },
  'read-approvals': { tier: 'read', what: "a job's permission prompts and their answers", from: LMCS },
  'read-jira': { tier: 'read', what: "a job's Jira writes", from: LMCS },
  'read-cost': { tier: 'read', what: 'what the runs cost (API-equivalent)', from: LMCS },
  'read-friction': { tier: 'read', what: 'whether each guardrail pays its way', from: LMCS },
  'read-triage-run': { tier: 'read', what: "the triage runs and their review lists", from: LMCS },
  'read-upnext': { tier: 'read', what: "Up next's suggestion", from: L },
  'read-setup': { tier: 'read', what: "the Setup screen's checks", from: L },
  'read-upgrade': { tier: 'read', what: "ARIADNE's own update state", from: L },
  'read-pr-state': { tier: 'read', what: "read a PR's merge state from its host now", from: L },
  'read-not-built': { tier: 'read', what: 'list merged jobs whose PR description says something was not built (reads each PR from GitHub)', from: L },
  // plan: the backlog and the settings files, never a job
  'add-item': { tier: 'plan', what: "add a planned item to a project (Add a job's checks)", from: LMP },
  'edit-item': { tier: 'plan', what: "edit an item's request, done when, MoSCoW or dependencies", from: LM },
  'move-item': { tier: 'plan', what: 'reorder an item (Up, Down, a drag)', from: LM },
  'skip-item': { tier: 'plan', what: 'skip an offered item for 24 hours', from: LM },
  'keep-going': { tier: 'plan', what: "set a project's keep going switch", from: LMP },
  unqueue: { tier: 'plan', what: 'take a start off the queue', from: LM },
  'add-repo': { tier: 'plan', what: 'add a repo (Add a repo)', from: LM },
  'edit-repo': { tier: 'plan', what: "change one field of a repo's entry in repos.json", from: LM },
  'edit-feedback': { tier: 'plan', what: 'change one field of feedback.json', from: LM },
  'upnext-change': { tier: 'plan', what: "Up next's Skip, Not mine and refresh", from: L },
  // act: presses a card or starts work
  'start-item': { tier: 'act', what: 'Start or Start again on a planned item', from: LMP },
  'answer-question': { tier: 'act', what: "answer a job's question", from: LMP },
  'approve-plan': { tier: 'act', what: 'Approve a plan', from: LMP },
  'send-plan-back': { tier: 'act', what: 'Send a plan back with a note', from: LMP },
  'approve-prompt': { tier: 'act', what: 'Yes on a permission prompt', from: LMP },
  'deny-prompt': { tier: 'act', what: 'No on a permission prompt', from: LMP },
  'open-pr': { tier: 'act', what: 'Open the PR', from: LM },
  'findings-decision': { tier: 'act', what: "the findings card's Fix again or Open the PR anyway", from: LM },
  merge: { tier: 'act', what: 'Merge a PR', from: LMP },
  'deploy-answer': { tier: 'act', what: "a deploy card's Deploy now (Yes, Retry) or Not now", from: LM },
  'size-decision': { tier: 'act', what: "the size card's Hand off or Carry on", from: LM },
  'restart-now': { tier: 'act', what: 'Restart now on a held restart', from: LM },
  // the laptop's own: ctl as before, never the phone, the chat or the MCP server
  'new-job': { tier: 'act', what: 'start a new job from text', from: L },
  'job-other': { tier: 'act', what: "a job's other buttons (tell, resume, base, Jira writes, PR found, update, merge when checks pass, It is merged, new repo, Retry on Opus, Hard)", from: L },
  'partial-decision': { tier: 'act', what: "a Partial job's Add follow-up or Accept as complete", from: L },
  cancel: { tier: 'act', what: 'cancel a job', from: L },
  clear: { tier: 'act', what: 'clear a done job off the board', from: L },
  'triage-run': { tier: 'act', what: "start or stop a triage run, or approve or skip a row of its review list", from: L },
  'deploy-commit': { tier: 'act', what: 'deploy a commit by its recipe', from: L },
  upgrade: { tier: 'act', what: "ARIADNE's own update", from: L },
  dev: { tier: 'act', what: 'dev holds (hold, release)', from: L },
  quit: { tier: 'act', what: 'quit ARIADNE', from: L },
} as const satisfies Record<string, Rule>;

export type RuleId = keyof typeof RULES;

/** Whether the row lets `place` do it. */
export function allowed(place: Place, id: RuleId): boolean {
  return (RULES[id].from as readonly Place[]).includes(place);
}

/** The rule a ctl verb is, given the words after it; null for a verb ctl doesn't know. */
export function ruleOfCommand(verb: string, rest: readonly string[]): RuleId | null {
  switch (verb) {
    case 'deploy':
      return ['yes', 'retry', 'not-now'].includes(rest[1] ?? '') ? 'deploy-answer' : 'deploy-commit';
    case 'upnext':
      return rest[0] ? 'upnext-change' : 'read-upnext';
    case 'upgrade':
      return rest[0] ? 'upgrade' : 'read-upgrade';
    case 'triage-run':
      return rest[0] === 'list' || !rest[0] ? 'read-triage-run' : 'triage-run';
    default:
      return Object.hasOwn(CTL_VERBS, verb) ? (CTL_VERBS[verb] ?? null) : null;
  }
}

/** Every ctl verb's row (deploy, upnext, upgrade and triage-run depend on their next word: `ruleOfCommand`). */
export const CTL_VERBS: Readonly<Record<string, RuleId>> = {
  jobs: 'read-jobs',
  job: 'read-job',
  runs: 'read-runs',
  waits: 'read-waits',
  project: 'read-projects',
  queue: 'read-queue',
  goals: 'read-goals',
  file: 'read-file',
  config: 'read-config',
  approvals: 'read-approvals',
  jira: 'read-jira',
  cost: 'read-cost',
  friction: 'read-friction',
  setup: 'read-setup',
  'pr-state': 'read-pr-state',
  'not-built': 'read-not-built',
  'accept-partial': 'partial-decision',
  'follow-up': 'partial-decision',
  'triage-run': 'triage-run',
  'item-add': 'add-item',
  'item-edit': 'edit-item',
  'item-move': 'move-item',
  skip: 'skip-item',
  'keep-going': 'keep-going',
  unqueue: 'unqueue',
  'add-repo': 'add-repo',
  'repo-set': 'edit-repo',
  'feedback-set': 'edit-feedback',
  start: 'start-item',
  answer: 'answer-question',
  'plan-ok': 'approve-plan',
  'plan-back': 'send-plan-back',
  approve: 'approve-prompt',
  deny: 'deny-prompt',
  'pr-ok': 'open-pr',
  findings: 'findings-decision',
  merge: 'merge',
  size: 'size-decision',
  'restart-now': 'restart-now',
  new: 'new-job',
  ticket: 'new-job',
  tell: 'job-other',
  resume: 'job-other',
  'retry-on-opus': 'job-other',
  hard: 'job-other',
  base: 'job-other',
  'jira-ok': 'job-other',
  'jira-skip': 'job-other',
  'pr-found': 'job-other',
  merged: 'job-other',
  'merge-when-checks-pass': 'job-other',
  update: 'job-other',
  'leave-update': 'job-other',
  'remote-yes': 'job-other',
  'remote-no': 'job-other',
  cancel: 'cancel',
  clear: 'clear',
  hold: 'dev',
  release: 'dev',
  quit: 'quit',
};

/**
 * Why a command may not run from `place`, or null. `tier` is what the caller says it is doing (an MCP tool's tier):
 * a command whose row is another tier is refused, so a read tool can never reach a plan or act verb.
 */
export function refusalOf(place: Place, id: RuleId | null, verb: string, tier?: Tier): string | null {
  if (id === null) return place === 'laptop' ? null : `refused: ${verb || 'that'} isn't a command ARIADNE takes from ${placeWords(place)}`;
  if (!allowed(place, id)) return `refused: ${RULES[id].what}: not allowed from ${placeWords(place)}`;
  const a = (t: Tier): string => (t === 'act' ? `an ${t}` : `a ${t}`);
  if (tier !== undefined && RULES[id].tier !== tier) return `refused: ${verb} is ${a(RULES[id].tier)} command, not ${a(tier)} one`;
  return null;
}

function placeWords(place: Place): string {
  return place === 'mcp' ? 'the MCP server' : place === 'laptop' ? 'ctl' : place === 'saim' ? "SAiM's reads" : `the ${place}`;
}

/** The phone's verbs (N2's collect: target, then verb) and the row each is. */
export const PHONE_VERBS: Readonly<Record<'wait' | 'job' | 'project', Readonly<Record<string, RuleId>>>> = {
  wait: { approve: 'approve-prompt', deny: 'deny-prompt', answer: 'answer-question', 'plan-ok': 'approve-plan', 'send-back': 'send-plan-back' },
  job: { merge: 'merge' },
  project: { start: 'start-item', 'add-job': 'add-item', 'keep-going': 'keep-going' },
};

/** Whether the phone may send `verb` at `target`: a verb it knows, on a row that lets the phone. */
export function phoneAllows(target: string, verb: string): boolean {
  const verbs = (PHONE_VERBS as Record<string, Record<string, RuleId>>)[target];
  const id = verbs && Object.hasOwn(verbs, verb) ? verbs[verb] : undefined;
  return id !== undefined && allowed('phone', id);
}

/**
 * The environment variable ARIADNE sets in every session it runs (a job's step, a revision), so the session, and
 * anything it starts (ctl, the MCP server), is known as a job's own: ctl and the MCP server send it on, and the control
 * endpoint refuses the call. No job can answer its own or another job's cards.
 */
export const JOB_SESSION_VAR = 'ARIADNE_JOB_SESSION';
/** The header that carries it to the control endpoint. */
export const JOB_SESSION_HEADER = 'x-ariadne-job-session';
/** The header naming where a control call comes from (`mcp`; none is the laptop's ctl). */
export const FROM_HEADER = 'x-ariadne-from';
/** The header naming the tier the caller says it is using (an MCP tool's). */
export const TIER_HEADER = 'x-ariadne-tier';
/** The name the MCP server is added to Claude Code under, so its tools are `mcp__ariadne__<tool>`. */
export const MCP_SERVER_NAME = 'ariadne';
export const JOB_SESSION_REFUSED = "refused: a job's own session can't drive ARIADNE (only Nick's own session can)";
