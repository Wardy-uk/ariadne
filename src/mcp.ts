// The ARIADNE MCP server: lets Nick's own interactive Claude Code session drive the running app. It holds no state and
// no secret of its own: every tool is one command line sent to the app's control endpoint (control.ts, the one `npm run
// ctl` uses, on 127.0.0.1 only), with the app's token read from <data>/control.json at the call and never returned.
//
// Three tiers, named so a read never presses (core/reach.ts): read_… change nothing; plan_… change the backlog or a
// settings file; act_… press a card or start work, and say so in their description. Each call tells the endpoint its
// tier, and the endpoint refuses a command of any other tier, so a read tool can't reach a pressing verb even by mistake.
// A session ARIADNE itself runs is refused: here (JOB_SESSION_VAR) and again at the endpoint (its header).
//
// MCP over stdio: one JSON-RPC message per line on stdin and stdout (initialize, tools/list, tools/call, ping). No SDK:
// this file and src/mcp-main.ts use only node: built-ins. Nothing else may write to stdout.

import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { FROM_HEADER, JOB_SESSION_HEADER, JOB_SESSION_REFUSED, JOB_SESSION_VAR, MCP_SERVER_NAME, type Tier, TIER_HEADER } from './core/reach.js';

export const NOT_RUNNING = "ARIADNE isn't running, so nothing was done: start it (Start menu, or npm run app), then try again.";

type Args = Record<string, unknown>;

export interface ToolDef {
  name: string;
  tier: Tier;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
  /** The control command for these arguments, or why the arguments won't do. */
  line(a: Args): string | { error: string };
}

const READS = 'Reads only: changes nothing and presses no card.';
const PRESSES = (card: string): string => `Presses ${card}, exactly as the window's button does, with the same checks.`;

const str = { type: 'string' } as const;
const job = { job: { type: 'string', description: 'The job id, e.g. job-1a2b3c' } };
const project = { project: { type: 'string', description: "The project's name (case ignored)" } };
const item = { item: { type: 'string', description: "The planned item's id in the project, e.g. D12" } };
const moscow = { type: 'string', enum: ['must', 'should', 'could', 'wont'] } as const;
const deps = { type: 'array', items: str, description: 'Planned item ids it depends on' } as const;

/** A word for a command line: one or more non-space characters, else why not. */
function word(a: Args, key: string): string | { error: string } {
  const v = a[key];
  return typeof v === 'string' && /^\S+$/.test(v.trim()) ? v.trim() : { error: `${key} is required, as one word` };
}
/** A one-line name (a project's), else why not. */
function name(a: Args, key: string): string | { error: string } {
  const v = a[key];
  return typeof v === 'string' && v.trim() !== '' && !/[\r\n]/.test(v) ? v.trim() : { error: `${key} is required, on one line` };
}
/** Text that may run over several lines, else why not. */
function body(a: Args, key: string): string | { error: string } {
  const v = a[key];
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : { error: `${key} is required` };
}
/** The words joined into a line, or the first one's error. */
function cmd(...parts: (string | { error: string })[]): string | { error: string } {
  const bad = parts.find((p) => typeof p !== 'string');
  return bad ?? (parts as string[]).join(' ');
}
function oneOf<T extends string>(a: Args, key: string, values: readonly T[]): T | { error: string } {
  const v = a[key];
  return typeof v === 'string' && (values as readonly string[]).includes(v) ? (v as T) : { error: `${key} is one of ${values.join(', ')}` };
}
/** A JSON verb's line: the given fields only. */
function withJson(verb: string, a: Args, keys: readonly string[], required: readonly string[]): string | { error: string } {
  const missing = required.find((k) => a[k] === undefined || a[k] === null || a[k] === '');
  if (missing !== undefined) return { error: `${missing} is required` };
  return `${verb} ${JSON.stringify(Object.fromEntries(keys.filter((k) => a[k] !== undefined).map((k) => [k, a[k]])))}`;
}
const schema = (properties: Record<string, unknown>, required: string[] = []): ToolDef['inputSchema'] => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

export const JOB_FILE_NAMES = ['brief', 'done-when', 'plan', 'findings', 'finding', 'handoff', 'summary', 'update'] as const;

export const TOOLS: readonly ToolDef[] = [
  // read
  { name: 'read_jobs', tier: 'read', description: `The jobs on the board, each with its stage, step and what waits. ${READS}`, inputSchema: schema({ all: { type: 'boolean', description: 'Include cleared jobs' } }), line: (a) => (a.all === true ? 'jobs --all' : 'jobs') },
  { name: 'read_job', tier: 'read', description: `One job: its card, its steps with runs and models, and a running step's last tool calls. ${READS}`, inputSchema: schema(job, ['job']), line: (a) => cmd('job', word(a, 'job')) },
  { name: 'read_runs', tier: 'read', description: `A job's Claude runs: step, outcome, model, turns, time and API-equivalent cost. ${READS}`, inputSchema: schema(job, ['job']), line: (a) => cmd('runs', word(a, 'job')) },
  { name: 'read_waits', tier: 'read', description: `Every card waiting on you, in the window's words, with the act_ tools that answer each. ${READS}`, inputSchema: schema({}), line: () => 'waits' },
  { name: 'read_projects', tier: 'read', description: `The projects, or one project's planned items by phase with their state, job and MoSCoW. ${READS}`, inputSchema: schema({ project: { type: 'string', description: 'A project name; leave out for all' } }), line: (a) => (a.project === undefined ? 'project' : cmd('project', name(a, 'project'))) },
  { name: 'read_queue', tier: 'read', description: `The queued starts, in the order they will run. ${READS}`, inputSchema: schema({}), line: () => 'queue' },
  { name: 'read_goals', tier: 'read', description: `The goals in rank order with progress and next job. ${READS}`, inputSchema: schema({}), line: () => 'goals' },
  { name: 'read_job_file', tier: 'read', description: `A job's handover file (brief, done-when, plan, findings, finding, handoff, summary, update), masked. ${READS}`, inputSchema: schema({ ...job, file: { type: 'string', enum: JOB_FILE_NAMES } }, ['job', 'file']), line: (a) => cmd('file', word(a, 'job'), oneOf(a, 'file', JOB_FILE_NAMES)) },
  { name: 'read_approvals', tier: 'read', description: `A job's permission prompts and how each was answered. ${READS}`, inputSchema: schema(job, ['job']), line: (a) => cmd('approvals', word(a, 'job')) },
  { name: 'read_jira_writes', tier: 'read', description: `A job's proposed and done Jira writes. ${READS}`, inputSchema: schema(job, ['job']), line: (a) => cmd('jira', word(a, 'job')) },
  { name: 'read_cost', tier: 'read', description: `What the runs cost (API-equivalent: Claude's list-price estimate, not a bill), overall or for one job. ${READS}`, inputSchema: schema({ job: { type: 'string' }, period: { type: 'string', enum: ['today', '7d', '30d', 'all'] } }), line: (a) => ['cost', ...(a.job !== undefined ? [String(a.job)] : []), ...(a.period !== undefined ? ['--period', String(a.period)] : [])].join(' ') },
  { name: 'read_repos_json', tier: 'read', description: `repos.json, with every key-like field left out and the rest masked. ${READS}`, inputSchema: schema({}), line: () => 'config repos' },
  { name: 'read_feedback_json', tier: 'read', description: `feedback.json (or says the built-in settings apply), key-like fields left out. ${READS}`, inputSchema: schema({}), line: () => 'config feedback' },
  // plan
  { name: 'plan_add_item', tier: 'plan', description: "Adds a planned item to a project through Add a job's checks (known repo, done when, ticket not already planned, dependencies). Into the given phase, else the current one. It is offered, never started. A request that names several parts, or asks for more than the size rule allows, comes back as a warning with an offer to split it (one job per part, each depending on the one before): send it again with confirmed true to add it anyway. A request that lets the agent stop at a part boundary without naming a follow-up job is refused. The project file is backed up first.", inputSchema: schema({ ...project, request: str, repo: str, doneWhen: str, moscow, dependsOn: deps, ticket: { type: 'string', description: 'A work item key, e.g. ND-123' }, phase: str, confirmed: { type: 'boolean' } }, ['project', 'request', 'repo', 'doneWhen']), line: (a) => withJson('item-add', a, ['project', 'request', 'repo', 'doneWhen', 'moscow', 'dependsOn', 'ticket', 'phase', 'confirmed'], ['project', 'request', 'repo', 'doneWhen']) },
  { name: 'plan_edit_item', tier: 'plan', description: "Edits a planned item's request, done when, MoSCoW or dependencies, with the same checks (no loop, no unknown item, not a running or merged one). A rating change that would leave a Must or Should depending on a Won't asks first, and so does a new request that names several parts or asks for more than the size rule allows (a warning with an offer to split it): send again with confirmed true. A request that lets the agent stop at a part boundary without naming a follow-up job is refused. The project file is backed up first.", inputSchema: schema({ ...project, ...item, request: str, doneWhen: str, moscow, dependsOn: deps, confirmed: { type: 'boolean' } }, ['project', 'item']), line: (a) => withJson('item-edit', a, ['project', 'item', 'request', 'doneWhen', 'moscow', 'dependsOn', 'confirmed'], ['project', 'item']) },
  { name: 'plan_move_item', tier: 'plan', description: "Moves a planned item one place up or down the plan, as the window's ▲ / ▼. The project file is backed up first.", inputSchema: schema({ ...project, ...item, step: { type: 'string', enum: ['up', 'down'] }, confirmed: { type: 'boolean' } }, ['project', 'item', 'step']), line: (a) => withJson('item-move', a, ['project', 'item', 'step', 'confirmed'], ['project', 'item', 'step']) },
  { name: 'plan_skip_item', tier: 'plan', description: 'Skips an offered planned item for 24 hours, as the window\'s Skip: keep going leaves it meanwhile.', inputSchema: schema({ ...project, ...item }, ['project', 'item']), line: (a) => cmd('skip', name(a, 'project'), word(a, 'item')) },
  { name: 'plan_set_keep_going', tier: 'plan', description: "Turns a project's keep going switch on or off, as the window's switch. On, keep going starts offered items by itself (each still stops at every card).", inputSchema: schema({ ...project, on: { type: 'boolean' } }, ['project', 'on']), line: (a) => (typeof a.on === 'boolean' ? cmd('keep-going', name(a, 'project'), a.on ? 'on' : 'off') : { error: 'on is required, true or false' }) },
  { name: 'plan_unqueue_item', tier: 'plan', description: 'Takes a queued start off the queue. Starts nothing.', inputSchema: schema({ ...project, ...item }, ['project', 'item']), line: (a) => cmd('unqueue', name(a, 'project'), word(a, 'item')) },
  { name: 'plan_add_repo', tier: 'plan', description: "Adds a repo through Add a repo: clones a URL, or registers a folder already cloned, as business or personal, with its remote and login checks. Opens Claude Code's folder trust tab as the window does.", inputSchema: schema({ url: str, folder: str, kind: { type: 'string', enum: ['business', 'personal'] } }, ['kind']), line: (a) => withJson('add-repo', a, ['url', 'folder', 'kind'], ['kind']) },
  { name: 'plan_set_repo_field', tier: 'plan', description: "Sets one field of one repo's entry in repos.json (null removes it), checked by the rules the app reads it with; no key or secret field. repos.json is backed up first.", inputSchema: schema({ repo: { type: 'string', description: "The repo's name" }, field: str, value: { description: 'The new value as JSON, or null to remove it' } }, ['repo', 'field', 'value']), line: (a) => withJson('repo-set', { ...a, value: a.value ?? null }, ['repo', 'field', 'value'], ['repo', 'field']) },
  { name: 'plan_set_feedback_field', tier: 'plan', description: 'Sets one field of feedback.json (space, owner, issueType, bugIssueType, fields; null removes it), checked as the app reads it. feedback.json is backed up first.', inputSchema: schema({ field: str, value: { description: 'The new value as JSON, or null to remove it' } }, ['field', 'value']), line: (a) => withJson('feedback-set', { ...a, value: a.value ?? null }, ['field', 'value'], ['field']) },
  // act
  { name: 'act_start_item', tier: 'act', description: `${PRESSES("a planned item's Start (or Start again once its job ended)")} Refused while a dependency hasn't merged (Start anyway stays the window's); on a busy repo it is queued.`, inputSchema: schema({ ...project, ...item }, ['project', 'item']), line: (a) => cmd('start', name(a, 'project'), word(a, 'item')) },
  { name: 'act_answer_question', tier: 'act', description: `${PRESSES("a job's question card, sending your answer")}`, inputSchema: schema({ ...job, answer: str }, ['job', 'answer']), line: (a) => cmd('answer', word(a, 'job'), body(a, 'answer')) },
  { name: 'act_approve_plan', tier: 'act', description: `${PRESSES("a job's plan card: Approve")} The build starts.`, inputSchema: schema(job, ['job']), line: (a) => cmd('plan-ok', word(a, 'job')) },
  { name: 'act_send_plan_back', tier: 'act', description: `${PRESSES("a job's plan card: Send it back, with your note")}`, inputSchema: schema({ ...job, note: str }, ['job', 'note']), line: (a) => cmd('plan-back', word(a, 'job'), body(a, 'note')) },
  { name: 'act_approve_prompt', tier: 'act', description: `${PRESSES('a permission prompt card: Yes')} The command runs. Use read_waits for the approval id.`, inputSchema: schema({ approval: str }, ['approval']), line: (a) => cmd('approve', word(a, 'approval')) },
  { name: 'act_deny_prompt', tier: 'act', description: `${PRESSES('a permission prompt card: No')}`, inputSchema: schema({ approval: str }, ['approval']), line: (a) => cmd('deny', word(a, 'approval')) },
  { name: 'act_open_pr', tier: 'act', description: `${PRESSES("a job's Open the PR card")} The branch is pushed and the PR opened.`, inputSchema: schema(job, ['job']), line: (a) => cmd('pr-ok', word(a, 'job')) },
  { name: 'act_findings_decision', tier: 'act', description: `${PRESSES("the findings card: Fix again, or Open the PR anyway")}`, inputSchema: schema({ ...job, choice: { type: 'string', enum: ['fix-again', 'open-pr-anyway'] } }, ['job', 'choice']), line: (a) => cmd('findings', word(a, 'job'), oneOf(a, 'choice', ['fix-again', 'open-pr-anyway'] as const)) },
  { name: 'act_merge', tier: 'act', description: `${PRESSES("a job's Merge")} The PR is read fresh and merged only if it can be (checks passed, no conflict); its deploy follows.`, inputSchema: schema(job, ['job']), line: (a) => cmd('merge', word(a, 'job')) },
  { name: 'act_deploy', tier: 'act', description: `${PRESSES("a job's deploy card: Deploy now (yes, also Retry), or Not now")}`, inputSchema: schema({ ...job, choice: { type: 'string', enum: ['yes', 'not-now'] } }, ['job', 'choice']), line: (a) => cmd('deploy', word(a, 'job'), oneOf(a, 'choice', ['yes', 'not-now'] as const)) },
  { name: 'act_size_decision', tier: 'act', description: `${PRESSES('the too-big card: Hand off to proper dev, or Carry on')}`, inputSchema: schema({ ...job, choice: { type: 'string', enum: ['handoff', 'carry-on'] } }, ['job', 'choice']), line: (a) => cmd('size', word(a, 'job'), oneOf(a, 'choice', ['handoff', 'carry-on'] as const)) },
  { name: 'act_restart_now', tier: 'act', description: `${PRESSES("a held restart's Restart now")} Every other running step stops (each resumes later) and ARIADNE restarts.`, inputSchema: schema(job, ['job']), line: (a) => cmd('restart-now', word(a, 'job')) },
];

/** Sends one command to the app; resolves to its answer, or null when the app isn't there to answer. */
export type ControlCall = (line: string, tier: Tier) => Promise<string | null>;

/**
 * The real call: <data>/control.json's port and token, POST /control on 127.0.0.1, saying it comes from the MCP
 * server and its tier (and, inside a job's session, which job: the endpoint refuses it). Null when there is no
 * control.json or nothing listens on its port (ARIADNE isn't running).
 */
export function controlCall(dataDir: string, env: NodeJS.ProcessEnv = process.env): ControlCall {
  return (line, tier) => {
    let port: number;
    let token: string;
    try {
      ({ port, token } = JSON.parse(readFileSync(join(dataDir, 'control.json'), 'utf8')) as { port: number; token: string });
    } catch {
      return Promise.resolve(null);
    }
    const data = Buffer.from(line, 'utf8');
    const jobSession = env[JOB_SESSION_VAR];
    const headers: Record<string, string | number> = { 'x-work-loop-token': token, [FROM_HEADER]: 'mcp', [TIER_HEADER]: tier, 'content-length': data.length };
    if (jobSession) headers[JOB_SESSION_HEADER] = jobSession;
    return new Promise((resolve) => {
      const req = request({ host: '127.0.0.1', port, path: '/control', method: 'POST', headers, timeout: 10 * 60_000 }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (text += c));
        res.on('end', () => resolve(res.statusCode === 200 ? text : text || `refused (${res.statusCode})`));
        res.on('error', () => resolve(null));
      });
      req.on('error', () => resolve(null));
      req.on('timeout', () => req.destroy());
      req.end(data);
    });
  };
}

/** One tool call: checked, then sent. Never throws. */
export async function callTool(toolName: string, args: unknown, call: ControlCall, env: NodeJS.ProcessEnv = process.env): Promise<{ text: string; isError: boolean }> {
  // A session ARIADNE runs never drives it: refused here, before anything is read or sent.
  if (env[JOB_SESSION_VAR]) return { text: JOB_SESSION_REFUSED, isError: true };
  const tool = TOOLS.find((t) => t.name === toolName);
  if (!tool) return { text: `there is no tool called ${toolName}`, isError: true };
  const a = (args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Args;
  const line = tool.line(a);
  if (typeof line !== 'string') return { text: line.error, isError: true };
  let out: string | null;
  try {
    out = await call(line, tool.tier);
  } catch {
    out = null;
  }
  if (out === null) return { text: NOT_RUNNING, isError: true };
  return { text: out, isError: /^(refused|error:|usage:)/.test(out) };
}

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

interface Rpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

/** Answers one JSON-RPC message (null for a notification). */
export async function handleMessage(msg: Rpc, call: ControlCall, version: string, env: NodeJS.ProcessEnv = process.env): Promise<object | null> {
  const reply = (result: object): object => ({ jsonrpc: '2.0', id: msg.id ?? null, result });
  const fail = (code: number, message: string): object => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
  const isRequest = msg.id !== undefined && msg.id !== null;
  switch (msg.method) {
    case 'initialize': {
      const asked = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, version },
        instructions: 'Drives the running ARIADNE app. read_ tools change nothing; plan_ tools change the backlog or a settings file; act_ tools press a card. Use read_waits to see what waits and which act_ tool answers it.',
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.tier === 'read', destructiveHint: t.tier === 'act', idempotentHint: t.tier === 'read', openWorldHint: false },
        })),
      });
    case 'tools/call': {
      const r = await callTool(String(msg.params?.name ?? ''), msg.params?.arguments ?? {}, call, env);
      return reply({ content: [{ type: 'text', text: r.text }], isError: r.isError });
    }
    default:
      return isRequest ? fail(-32601, `method not found: ${String(msg.method)}`) : null;
  }
}
