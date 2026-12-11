// One headless `claude -p` run per step, on Nick's own login. See docs/claude-cli.md for what each flag and
// event field is based on (docs or tested).

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Exec } from './exec.js';
import { killTree } from './processes.js';

/** How to start `claude`: the real one is `{ file: 'claude', args: [] }`. Tests put a fake here. */
export interface ClaudeCommand {
  file: string;
  args: string[];
}

/** Variables that would make `claude` use a key or another provider instead of the login. Never passed on. */
const AUTH_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

export function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (AUTH_VARS.includes(k.toUpperCase()) || k.toUpperCase().startsWith('CLAUDE_CODE_USE_')) continue;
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
  prompt: string;
  sessionId: string;
  /** Resume `sessionId`, or start a new session with that id. */
  resume: boolean;
  settingsFile: string;
  /** Drop every MCP server (and claude.ai connector) to keep the context small. Off only for Jira steps. */
  strictMcp: boolean;
  /** The method plugin's folder. */
  pluginDir: string;
}

export function stepArgs(a: StepArgs): string[] {
  return [
    '-p',
    a.prompt,
    '--output-format',
    'stream-json',
    '--verbose',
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
}

export function startClaude(
  cmd: ClaudeCommand,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  onInit: (init: RunInit) => void,
): RunningClaude {
  const child = spawn(cmd.file, [...cmd.args, ...args], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let init: RunInit | null = null;
  let result: RunResult['result'] = null;
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
  createInterface({ input: child.stdout }).on('line', (line) => {
    const event = parseEvent(line);
    if (event?.type === 'init') {
      init = event.init;
      onInit(init);
    } else if (event?.type === 'result') {
      result = event.result;
    }
  });
  const done = new Promise<RunResult>((resolve) => {
    child.on('error', (err) => {
      stderr += String(err);
    });
    child.on('close', (code) => resolve({ exitCode: code, init, result, stderrTail: stderr.trim() }));
  });
  return {
    pid: child.pid,
    done,
    kill: () => {
      if (child.pid !== undefined && child.exitCode === null) killTree(child.pid);
    },
  };
}

type ParsedEvent =
  | { type: 'init'; init: RunInit }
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
