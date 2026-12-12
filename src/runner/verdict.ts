// The safety check on an approval card: a short `claude -p` call that reads what the step wants, its own words for it,
// its last few actions and the worktree's uncommitted changes, and advises allow, deny or ask. Nick still answers.
// Tested on 2.1.341 (12 Dec 2026) with job-c2a323's `git checkout -- vesta/vite.config.js` card, which would have thrown
// away the step's uncommitted fix: Sonnet and Haiku both said DENY, naming the fix, in about 9 s. Sonnet's sentence was
// tighter; about $0.014 a check at list price. No settings sources: Nick's hooks and settings play no part in it.

import type { Verdict } from '../core/job.js';
import type { ClaudeCommand } from './claude.js';
import type { Exec } from './exec.js';

export interface VerdictInput {
  step: string;
  request: string;
  /** The card's line: the tool and what it acts on. */
  summary: string;
  description?: string;
  /** The step's last tool calls, oldest first. */
  recent: string[];
  /** `git status --short` and `git diff HEAD` of the job's worktree. */
  changes: string;
}

const SYSTEM =
  'You check one action an AI coding agent wants to take, for an engineer who must click Allow or Deny. ' +
  'Answer with one line only, starting with ALLOW:, DENY: or ASK:, then one plain sentence of at most 25 words saying why. ' +
  'ALLOW when it is clearly harmless here. DENY when it could lose work, touch things outside the job, reach out over ' +
  'the network unasked, or do something a customer could see. ASK when it depends on something only the engineer knows.';

/** How long the app waits for advice before the card says there is none. */
export const VERDICT_TIMEOUT_MS = 90_000;

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n[cut]` : text);

/** The check's prompt, kept short: it goes on the command line, which Windows limits to 32k characters. */
export function verdictPrompt(i: VerdictInput): string {
  return [
    `Step: ${i.step}. Job: ${cut(i.request.trim(), 600)}`,
    ...(i.description ? [`The agent says: ${i.description}`] : []),
    `Action: ${cut(i.summary, 3000)}`,
    `Its recent actions, oldest first:\n${cut(i.recent.join('\n'), 2000) || '(none seen)'}`,
    `Uncommitted changes in its worktree:\n${cut(i.changes.trim(), 4000) || '(none)'}`,
  ].join('\n\n');
}

export function verdictArgs(prompt: string): string[] {
  return [
    '-p',
    prompt,
    '--output-format',
    'json',
    '--model',
    'sonnet',
    '--tools',
    '',
    '--setting-sources',
    '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--system-prompt',
    SYSTEM,
  ];
}

const UNCLEAR: Verdict = { call: 'none', why: 'The safety check gave no clear answer.' };

export function parseVerdict(text: string): Verdict {
  const m = /^(ALLOW|DENY|ASK):\s*(.+)$/s.exec(text.trim());
  if (!m) return UNCLEAR;
  return { call: (m[1] as string).toLowerCase() as Verdict['call'], why: (m[2] as string).trim() };
}

/** Runs the check. Never throws: a failure is advice of `none`, with why. */
export async function assess(exec: Exec, cmd: ClaudeCommand, env: NodeJS.ProcessEnv, cwd: string, input: VerdictInput): Promise<Verdict> {
  const call = exec(cmd.file, [...cmd.args, ...verdictArgs(verdictPrompt(input))], { cwd, env }).then((r) => {
    if (r.code !== 0) return { call: 'none', why: `The safety check failed: ${(r.stderr || r.stdout).trim().slice(0, 150)}` } as Verdict;
    const out = JSON.parse(r.stdout) as { result?: unknown; is_error?: boolean };
    return out.is_error === true || typeof out.result !== 'string' ? UNCLEAR : parseVerdict(out.result);
  });
  const late = new Promise<Verdict>((resolve) => {
    setTimeout(() => resolve({ call: 'none', why: 'The safety check took too long.' }), VERDICT_TIMEOUT_MS).unref();
  });
  return Promise.race([call, late]).catch((err: unknown) => ({
    call: 'none' as const,
    why: `The safety check failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200),
  }));
}
