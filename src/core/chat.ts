// The chat in the window, pure: what the chat's claude may use, how it is started, the conversation's shape, and the
// masked snapshot it reads. This first slice is read-only: the chat has Read, Grep and Glob over a copy of ARIADNE's
// state, and no tool that changes anything (docs/pilot.md, "Chat"). The change tools are later jobs.

import type { Effort } from './models.js';
import { maskContacts } from './feedback.js';
import { maskSecrets } from './secrets.js';

/** The only tools the chat's claude has. A test holds this list to names that read and nothing else. */
export const CHAT_TOOLS = ['Read', 'Grep', 'Glob'] as const;

/** Refused by name as well, so the chat has none of them whatever else is switched on. */
export const CHAT_DENY = ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'PowerShell', 'AskUserQuestion'] as const;

/** The step's id in the run record (`step_runs.job_id` and `step`): it belongs to no job. */
export const CHAT_RUN_ID = 'chat';

/** The system prompt's addition: one paragraph, no new lines (it goes on the command line). */
export const CHAT_RULES =
  "You are the chat inside ARIADNE, answering Nick's questions about its jobs, steps, cards, projects, runs, repos and findings. " +
  'Your folder holds a copy of ARIADNE taken just before his message: jobs.json, projects.json, runs.json, repos.json, feedback.json, log.txt, ' +
  'and jobs/<id>/ with a job\'s brief, done-when, plan, findings, handoff, summary and update files where they exist. ' +
  'Read them with Read, Grep and Glob, and say so when something may have moved on since the copy. ' +
  'You are read-only: you cannot change a job, a project, a repo entry or a setting, approve or deny a card, OK a plan or send one back, merge, deploy, ' +
  'restart, write to Jira, or delete anything, and you never edit any file. If asked, say so plainly and say where he does it (the card or the window\'s button). ' +
  'If Nick asks for a code change, make none and edit nothing: say that adding it to a project as a planned job with a brief and a done-when is not available in the chat yet, ' +
  'and that he can add it with Add a job on the project screen. ' +
  'Never print a password, key or token, and never print an email address or phone number: the copy is masked, so keep it masked. ' +
  'Name a job by its title as well as its id.';

/** The settings file the chat's run is given: nothing allowed by it, the writing and web tools refused, reads kept to its folder. */
export function chatSettings(): { permissions: { deny: string[]; blockReadsOutsideWorkingDirectories: true } } {
  return { permissions: { deny: [...CHAT_DENY], blockReadsOutsideWorkingDirectories: true } };
}

export interface ChatArgs {
  sessionId: string;
  /** Resume `sessionId` (a turn already ran on it), or start a new session with that id. */
  resume: boolean;
  /** From Options' `chat` row (`modelFor`). */
  model: string;
  effort: Effort;
  settingsFile: string;
}

/**
 * One chat turn's command line (flags as `claude --help` lists them on 2.1.341, docs/claude-cli.md "The chat"). The
 * message goes in on stdin as the first stream-json message, as a step's prompt does. No `--plugin-dir`: the method
 * isn't loaded. `--setting-sources ""` loads none of the laptop's settings, hooks or allow rules; `--permission-mode
 * dontAsk` refuses anything not allowed, with no prompt to answer.
 */
export function chatArgs(a: ChatArgs): string[] {
  const tools = CHAT_TOOLS.join(',');
  return [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--replay-user-messages',
    ...(a.resume ? ['--resume', a.sessionId] : ['--session-id', a.sessionId]),
    '--model',
    a.model,
    '--effort',
    a.effort,
    '--tools',
    tools,
    '--allowedTools',
    tools,
    '--disallowedTools',
    CHAT_DENY.join(','),
    '--setting-sources',
    '',
    '--settings',
    a.settingsFile,
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--permission-mode',
    'dontAsk',
    '--append-system-prompt',
    CHAT_RULES,
  ];
}

// ---- the conversation ----

export interface ChatMessage {
  role: 'user' | 'assistant' | 'note';
  /** Masked before it is saved. */
  text: string;
  at: string;
  /** An assistant message's reads, a line each ("Read: jobs.json"), so the window shows what it did step by step. */
  tools?: string[];
}

export interface ChatConversation {
  sessionId: string;
  startedAt: string;
  /** A turn has run on `sessionId`: the next one resumes it. */
  sessionStarted: boolean;
  messages: ChatMessage[];
}

export function newConversation(sessionId: string, at: string): ChatConversation {
  return { sessionId, startedAt: at, sessionStarted: false, messages: [] };
}

/** conversation.json as read, or null when it isn't one. */
export function parseConversation(raw: unknown): ChatConversation | null {
  if (raw === null || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.sessionId !== 'string' || c.sessionId === '' || typeof c.startedAt !== 'string' || !Array.isArray(c.messages)) return null;
  const messages: ChatMessage[] = [];
  for (const m of c.messages as unknown[]) {
    if (m === null || typeof m !== 'object') return null;
    const { role, text, at, tools } = m as Record<string, unknown>;
    if ((role !== 'user' && role !== 'assistant' && role !== 'note') || typeof text !== 'string' || typeof at !== 'string') return null;
    const lines = Array.isArray(tools) ? tools.filter((t): t is string => typeof t === 'string') : [];
    messages.push({ role, text, at, ...(lines.length > 0 ? { tools: lines } : {}) });
  }
  return { sessionId: c.sessionId, startedAt: c.startedAt, sessionStarted: c.sessionStarted === true, messages };
}

/** `20261216-103000` from an ISO time: the name New chat files the old conversation under. */
export function archiveName(at: string): string {
  return at.replace(/\.\d+Z?$/, '').replace(/Z$/, '').replace(/[-:]/g, '').replace('T', '-');
}

/** A tool call as the transcript's line: the absolute path of the chat's folder cut away, one line, 160 characters at most. */
export function toolLine(call: string, contextDir: string): string {
  const here = contextDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const text = call.replace(/\\/g, '/').split(here).join('.').replace(/\.\/+/g, './').replace(/\s+/g, ' ').trim();
  const masked = maskText(text);
  return masked.length > 160 ? `${masked.slice(0, 159)}…` : masked;
}

// ---- masking ----

const HIDDEN = '[hidden]';
/** The longest line maskText takes whole. */
export const LINE_MAX = 4000;
/** A date or time as ARIADNE writes them: kept whole, since a phone number's pattern would otherwise take `2026-12-16`. */
const ISO_TIME = /\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?/g;

/**
 * Secrets become `[hidden]`, then emails `[email]` and phone numbers `[phone]` (feedback.ts's patterns), leaving ISO
 * times alone. Everything the chat is given, and everything it says that is kept, goes through this.
 */
export function maskText(text: string): string {
  // The secret patterns slow down on one very long unbroken run (a 40,000-character one took two seconds, in the main
  // process): a line past LINE_MAX is cut, and says so.
  const bounded = text
    .split('\n')
    .map((l) => (l.length > LINE_MAX ? `${l.slice(0, LINE_MAX)} [line cut]` : l))
    .join('\n');
  const secretFree = maskSecrets(bounded, HIDDEN).text;
  let out = '';
  let last = 0;
  for (const m of secretFree.matchAll(ISO_TIME)) {
    out += maskContacts(secretFree.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + maskContacts(secretFree.slice(last));
}

/** A name that may hold a secret: not copied. Broad on purpose (anything ending in "key" goes), as repos.json and feedback.json are typed by hand. */
const KEY_LIKE = /token|secret|passw|pwd|credential|authoriz|key$|bearer|connection.?string/i;

export function isKeyLike(name: string): boolean {
  return KEY_LIKE.test(name);
}

/** The value with every field named like a key left out, however deep. */
export function dropKeyLike(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => dropKeyLike(v));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([k]) => !isKeyLike(k)).map(([k, v]) => [k, dropKeyLike(v)]));
  }
  return value;
}

/** The value with every string masked, however deep. */
export function maskDeep(value: unknown): unknown {
  if (typeof value === 'string') return maskText(value);
  if (Array.isArray(value)) return value.map((v) => maskDeep(v));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [maskText(k), maskDeep(v)]));
  }
  return value;
}

// ---- the snapshot ----

/** The handover files of a job the snapshot copies, where the job's worktree still has them. */
export const JOB_FILES = ['brief.md', 'done-when.md', 'plan.md', 'findings.md', 'finding.md', 'handoff.md', 'summary.md', 'update.md'] as const;
export type JobFile = (typeof JOB_FILES)[number];

/** One job as the chat is told of it. */
export interface ChatJob {
  id: string;
  title: string;
  kind: string;
  ticket: string | null;
  repo: string;
  stage: string;
  step: string | null;
  running: boolean;
  /** What the card says it waits on, in its own words. */
  waits: string[];
  stopped: string | null;
  closed: string | null;
  cleared: boolean;
  pr: string | null;
  deploy: string | null;
  now: string;
  project: string | null;
  request: string;
}

export interface ChatRun {
  job: string;
  step: string;
  model: string | null;
  effort: string | null;
  startedAt: string;
  endedAt: string | null;
  outcome: string | null;
  durationMs: number | null;
  costUsd: number | null;
}

export interface SnapshotInput {
  now: string;
  jobs: ChatJob[];
  /** `Projects.views()`, as data. */
  projects: unknown;
  runs: ChatRun[];
  /** repos.json and feedback.json as parsed, or `{ error }` when they don't, or null when there is no file. */
  repos: unknown;
  feedback: unknown;
  logLines: string[];
  files: { jobId: string; name: string; text: string }[];
}

export interface SnapshotFile {
  /** Relative to the snapshot's folder, `/` separated. */
  path: string;
  text: string;
}

export const FILE_MAX_CHARS = 40_000;
export const LOG_LINES = 200;
export const LOG_LINE_MAX = 400;
export const RUNS_MAX = 500;

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}\n[cut: the rest is left out]\n` : text);
const json = (v: unknown, keys: 'keep' | 'drop'): string => `${JSON.stringify(maskDeep(keys === 'drop' ? dropKeyLike(v) : v), null, 2)}\n`;
const safeName = (s: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s);

/**
 * The files the chat reads, every text masked. repos.json and feedback.json lose any field named like a key. A job's
 * file is copied only for an id and a name that are plain, and only a name in `JOB_FILES`.
 */
export function snapshotOf(i: SnapshotInput): SnapshotFile[] {
  const files: SnapshotFile[] = [
    {
      path: 'about.txt',
      text: `${maskText(
        `Copy of ARIADNE taken at ${i.now}, before this message. Jobs, steps and cards may have moved on since.\n` +
          'jobs.json: every job on the board (cleared ones marked). projects.json: projects with their phases and planned jobs. runs.json: Claude runs, newest last.\n' +
          'repos.json and feedback.json: the settings, with any key-like field left out. log.txt: the tail of the app logs. jobs/<id>/: that job\'s handover files.\n',
      )}`,
    },
    { path: 'jobs.json', text: json(i.jobs, 'keep') },
    { path: 'projects.json', text: json(i.projects, 'keep') },
    { path: 'runs.json', text: json(i.runs.slice(-RUNS_MAX), 'keep') },
    { path: 'repos.json', text: json(i.repos ?? { note: 'there is no repos.json' }, 'drop') },
    { path: 'feedback.json', text: json(i.feedback ?? { note: 'there is no feedback.json: the built-in settings apply' }, 'drop') },
    { path: 'log.txt', text: `${maskText(i.logLines.slice(-LOG_LINES).map((l) => (l.length > LOG_LINE_MAX ? l.slice(0, LOG_LINE_MAX) : l)).join('\n'))}\n` },
  ];
  for (const f of i.files) {
    if (!safeName(f.jobId) || !(JOB_FILES as readonly string[]).includes(f.name)) continue;
    files.push({ path: `jobs/${f.jobId}/${f.name}`, text: cut(maskText(f.text), FILE_MAX_CHARS) });
  }
  return files;
}

/** What the window shows: the saved conversation, whether a turn is running, and why the last Send didn't go through. */
export interface ChatView {
  messages: ChatMessage[];
  busy: boolean;
  /** Why the last Send could not run (claude missing or signed out, or a failed turn), until the next Send or New chat. */
  error: string | null;
}
