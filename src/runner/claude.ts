// One headless `claude -p` run per step, on Nick's own login. See docs/claude-cli.md for what each flag and
// event field is based on (docs or tested).

import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { summarise } from './approvals.js';
import type { Exec } from './exec.js';
import { killTree } from './processes.js';

/** How to start `claude`: the real one comes from resolveClaude(). Tests put a fake here. */
export interface ClaudeCommand {
  file: string;
  args: string[];
  /** As `claude --version` gave it at startup, for the record of each run. */
  version?: string | null;
}

/**
 * Finds the claude on PATH once, when the app starts: its full path and version. Every run, the sign-in check and
 * every resume use that one file, so a resume never meets a different install than the step ran with. Spawning
 * without a shell finds only an .exe on Windows, so that is what is looked for.
 */
export function resolveClaude(env: NodeJS.ProcessEnv): ClaudeCommand {
  const [finder, name] = process.platform === 'win32' ? ['where.exe', 'claude.exe'] : ['which', 'claude'];
  let file: string | undefined;
  try {
    file = execFileSync(finder, [name], { env, encoding: 'utf8', windowsHide: true })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l !== '');
  } catch {
    file = undefined;
  }
  if (file === undefined) throw new Error(`no ${name} on PATH: install Claude Code, then start the app again`);
  let version: string | null = null;
  try {
    version = execFileSync(file, ['--version'], { env, encoding: 'utf8', windowsHide: true }).trim().split(/\s+/)[0] ?? null;
  } catch {
    version = null;
  }
  return { file, args: [], version };
}

/** Variables that would make `claude` use a key or another provider instead of the login. Never passed on. */
const AUTH_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];
/** Set inside a Claude Code session. A claude started under it may not save its session, which a resume needs. */
const SESSION_VARS = ['CLAUDE_CODE_CHILD_SESSION'];

export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const key = k.toUpperCase();
    if (AUTH_VARS.includes(key) || SESSION_VARS.includes(key) || key.startsWith('CLAUDE_CODE_USE_')) continue;
    clean[k] = v;
  }
  return clean;
}

/** Null when `claude` is signed in with a claude.ai subscription; otherwise why no step may run. */
export async function checkSubscription(exec: Exec, cmd: ClaudeCommand, env: NodeJS.ProcessEnv): Promise<string | null> {
  const r = await exec(cmd.file, [...cmd.args, 'auth', 'status'], { env });
  let status: { loggedIn?: boolean; authMethod?: string };
  try {
    status = JSON.parse(r.stdout) as typeof status;
  } catch {
    return `could not read \`claude auth status\`: ${(r.stderr || r.stdout).trim().slice(0, 200)}`;
  }
  if (status.authMethod !== 'claude.ai') {
    return `claude is signed in with "${status.authMethod ?? 'nothing'}", not a claude.ai subscription`;
  }
  return null;
}

export interface StepArgs {
  sessionId: string;
  /** Resume `sessionId`, or start a new session with that id. */
  resume: boolean;
  settingsFile: string;
  /** Drop every MCP server (and claude.ai connector) to keep the context small. Off only for Jira steps. */
  strictMcp: boolean;
  /** The method plugin's folder. */
  pluginDir: string;
}

/**
 * The prompt is not among these: with `--input-format stream-json` it goes in on stdin as the first message, and
 * the card's message box sends more on the same stdin (docs/claude-cli.md, "Talking to a running step").
 */
export function stepArgs(a: StepArgs): string[] {
  return [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--replay-user-messages',
    ...(a.resume ? ['--resume', a.sessionId] : ['--session-id', a.sessionId]),
    '--permission-mode',
    'acceptEdits',
    // No AskUserQuestion: a step asks through question.md. No PowerShell tool: every rule, the never-trust list
    // included, is written and tested for Bash, so commands go through Bash only.
    '--disallowedTools',
    'AskUserQuestion,PowerShell',
    '--settings',
    a.settingsFile,
    '--plugin-dir',
    a.pluginDir,
    ...(a.strictMcp ? ['--strict-mcp-config'] : []),
  ];
}

export interface RunInit {
  sessionId: string;
  apiKeySource: string;
  /** The plugins that loaded: name and folder. */
  plugins: { name: string; path: string }[];
  /** Plugins that failed to load, as "<plugin>: <message>". */
  pluginErrors: string[];
}

export interface RunResult {
  exitCode: number | null;
  init: RunInit | null;
  result: {
    subtype: string;
    isError: boolean;
    text: string;
    numTurns: number | null;
    durationMs: number | null;
    costUsd: number | null;
  } | null;
  stderrTail: string;
}

export interface RunningClaude {
  pid: number | undefined;
  done: Promise<RunResult>;
  kill(): void;
  /** Sends a message into the running session. False if the run has already stopped taking input. */
  send(text: string): boolean;
}

export interface StartOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The first message on stdin. */
  prompt: string;
  onInit: (init: RunInit) => void;
  /** A message sent with send() was taken into a turn. */
  onMessageTaken?: () => void;
  /** The step called a tool: one line, as a card would show it. */
  onTool?: (call: string) => void;
  /** Any stream-json event came in: a sign of life, whatever the event. Called before onInit and onTool. */
  onEvent?: () => void;
  /** A `rate_limit_event` came in with at least one readable usage window. */
  onRateLimit?: (windows: UsageWindow[]) => void;
}

/**
 * One usage limit window from a `rate_limit_event` (docs/claude-cli.md): its key as the event names it (`five_hour`,
 * `seven_day`, or another such as a model's own), how much of it is used (0 to 1), and when it resets (Unix seconds).
 */
export interface UsageWindow {
  key: string;
  utilization: number;
  resetsAt: number;
}

/** How long a run waits for a new turn after a result, when a sent message hasn't been replayed yet. */
export const UNTAKEN_MESSAGE_WAIT_MS = 15_000;

export function startClaude(cmd: ClaudeCommand, args: string[], o: StartOptions): RunningClaude {
  const child = spawn(cmd.file, [...cmd.args, ...args], { cwd: o.cwd, env: o.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let init: RunInit | null = null;
  let result: RunResult['result'] = null;
  let stderr = '';
  // Every message sent is replayed once when a turn takes it in. stdin stays open until each one has been, so a
  // message sent late still reaches the session; closing it then lets the run end.
  let sent = 0;
  let replayed = 0;
  let open = true;
  let untaken: NodeJS.Timeout | null = null;
  const close = (): void => {
    if (untaken !== null) clearTimeout(untaken);
    if (open) child.stdin.end();
    open = false;
  };
  const write = (text: string): boolean => {
    if (!open || child.stdin.destroyed) return false;
    sent++;
    child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`);
    return true;
  };
  child.stdin.on('error', () => (open = false));
  child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (untaken !== null) clearTimeout(untaken);
    untaken = null;
    if (o.onEvent && isJson(line)) o.onEvent();
    const event = parseEvent(line);
    if (event?.type === 'init') {
      if (init === null) {
        init = event.init;
        o.onInit(init);
      }
    } else if (event?.type === 'tools') {
      for (const call of event.calls) o.onTool?.(call);
    } else if (event?.type === 'rate-limit') {
      o.onRateLimit?.(event.windows);
    } else if (event?.type === 'replay') {
      replayed++;
      if (replayed > 1) o.onMessageTaken?.();
    } else if (event?.type === 'result') {
      result = event.result;
      if (replayed >= sent) close();
      else untaken = setTimeout(close, UNTAKEN_MESSAGE_WAIT_MS);
    }
  });
  const done = new Promise<RunResult>((resolve) => {
    child.on('error', (err) => {
      stderr += String(err);
    });
    child.on('close', (code) => {
      close();
      resolve({ exitCode: code, init, result, stderrTail: stderr.trim() });
    });
  });
  write(o.prompt);
  return {
    pid: child.pid,
    done,
    kill: () => {
      if (child.pid !== undefined && child.exitCode === null) killTree(child.pid);
    },
    send: write,
  };
}

function isJson(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}

type ParsedEvent =
  | { type: 'init'; init: RunInit }
  /** A stdin message taken into a turn (`--replay-user-messages`). */
  | { type: 'replay' }
  /** The tools the step called in one message, a line each, for the safety check on a card. */
  | { type: 'tools'; calls: string[] }
  /** The usage limits as the step's stream last gave them: only the windows that read whole. */
  | { type: 'rate-limit'; windows: UsageWindow[] }
  | { type: 'result'; result: NonNullable<RunResult['result']> };

/** Reads one line of `--output-format stream-json`. Only the events the runner acts on; the rest are null. */
export function parseEvent(line: string): ParsedEvent | null {
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (e.type === 'system' && e.subtype === 'init') {
    const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
    return {
      type: 'init',
      init: {
        sessionId: String(e.session_id),
        apiKeySource: String(e.apiKeySource),
        plugins: list(e.plugins).map((p) => ({ name: String(p.name), path: String(p.path) })),
        pluginErrors: list(e.plugin_errors).map((p) => `${String(p.plugin)}: ${String(p.message)}`),
      },
    };
  }
  if (e.type === 'user' && e.isReplay === true) return { type: 'replay' };
  if (e.type === 'assistant') {
    const content = (e.message as { content?: unknown } | undefined)?.content;
    const calls = (Array.isArray(content) ? (content as Record<string, unknown>[]) : [])
      .filter((c) => c.type === 'tool_use')
      .map((c) => summarise(String(c.name), (c.input as Record<string, unknown> | undefined) ?? {}));
    return calls.length > 0 ? { type: 'tools', calls } : null;
  }
  if (e.type === 'rate_limit_event') {
    const windows = usageWindows(e);
    return windows.length > 0 ? { type: 'rate-limit', windows } : null;
  }
  if (e.type === 'result') {
    const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);
    return {
      type: 'result',
      result: {
        subtype: String(e.subtype),
        isError: e.is_error === true,
        text: typeof e.result === 'string' ? e.result : '',
        numTurns: num(e.num_turns),
        durationMs: num(e.duration_ms),
        costUsd: num(e.total_cost_usd),
      },
    };
  }
  return null;
}

/**
 * The windows in a `rate_limit_event`: `rate_limit_info.unifiedWindows`, keyed by window, each with `utilization`
 * (0 to 1) and `resetsAt` (Unix seconds). A window missing either, as a finite number, is left out; any other field
 * (status, thresholds, overage) is ignored.
 */
function usageWindows(e: Record<string, unknown>): UsageWindow[] {
  const info = e.rate_limit_info;
  const all = info !== null && typeof info === 'object' ? (info as Record<string, unknown>).unifiedWindows : undefined;
  if (all === null || typeof all !== 'object' || Array.isArray(all)) return [];
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const windows: UsageWindow[] = [];
  for (const [key, w] of Object.entries(all as Record<string, unknown>)) {
    if (w === null || typeof w !== 'object') continue;
    const { utilization, resetsAt } = w as Record<string, unknown>;
    if (finite(utilization) && finite(resetsAt)) windows.push({ key, utilization, resetsAt });
  }
  return windows;
}
