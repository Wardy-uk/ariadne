// A follow-up on a drafted Jira note or comment, pure: the prompt Claude is given, the command line it runs with and how
// its reply is read. The run resumes the session that read the ticket, but with Read, Grep and Glob only (the chat's
// lock-down): it has no Bash, so no twg and no gh, no Edit or Write, and no way to send the app an event. It can only
// answer with text, and the app (never the model) turns that text into the card's new draft. Nick still presses Post.

import type { Effort } from './models.js';
import { CHAT_DENY, CHAT_TOOLS, chatSettings } from './chat.js';
import type { JiraWrite } from './job.js';
import { maskSecrets } from './secrets.js';

/** The prompt's first line: the fake claude in the runner's tests tells a revision from a step by it. */
export const REVISE_MARK = 'ARIADNE follow-up on a Jira draft';

/** The longest reply taken as a draft: a runaway answer is a failure, not a card full of text. */
export const REVISE_MAX = 30_000;

/** What the run is given as its permissions: the chat's (nothing allowed by the file, the writing and web tools refused). */
export const reviseSettings = chatSettings;

const KIND_WORDS: Partial<Record<JiraWrite['kind'], string>> = {
  'internal-note': 'an internal note (staff only, never shown to the customer)',
  comment: 'a comment',
};

/**
 * The prompt for one follow-up. `text` is the card's text exactly as Nick has it now (his hand edits included), so a
 * revision starts from what he sees. The reply is the whole new text and nothing else.
 */
export function revisePrompt(write: Pick<JiraWrite, 'ticket' | 'kind'>, text: string, instruction: string): string {
  return [
    REVISE_MARK,
    '',
    `You drafted ${KIND_WORDS[write.kind] ?? 'a note'} for ${write.ticket}, and Nick wants it changed. This is the text as it stands now, with any edits he has made by hand:`,
    '',
    '<<<',
    text,
    '>>>',
    '',
    `What Nick asks: ${instruction}`,
    '',
    'Reply with the whole new text only, nothing before or after it, no quotation marks and no code fence around it. ' +
      "Don't run anything, don't edit any file, and don't say it has been posted or sent: Nick posts it himself.",
  ].join('\n');
}

export interface ReviseArgs {
  /** The session that drafted the text (`job.sessions.author`): always resumed. */
  sessionId: string;
  model: string;
  effort: Effort;
  settingsFile: string;
}

/**
 * The revision's command line, flags as the chat's (docs/claude-cli.md, "The chat"): `--tools` and `--allowedTools`
 * exactly Read, Grep and Glob, the rest refused by name, no laptop settings or hooks (`--setting-sources ""`), no MCP, no
 * slash commands, no `--plugin-dir` and so no method, and `dontAsk`, so nothing waits on an approval card.
 */
export function reviseArgs(a: ReviseArgs): string[] {
  const tools = CHAT_TOOLS.join(',');
  return [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--replay-user-messages',
    '--resume',
    a.sessionId,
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
  ];
}

export type RevisedText = { ok: true; text: string } | { ok: false; reason: string };

/** The revision's reply as a draft: trimmed and masked, or why there is none. One line each. Never throws. */
export function reviseReply(result: { isError: boolean; text: string } | null, stderrTail = ''): RevisedText {
  if (result === null) {
    const why = stderrTail.trim().split(/\r?\n/).filter(Boolean).pop();
    return { ok: false, reason: `claude stopped without an answer${why ? `: ${oneLine(why)}` : ''}` };
  }
  if (result.isError) return { ok: false, reason: `claude couldn't revise it: ${oneLine(result.text) || 'it reported an error'}` };
  const text = result.text.trim();
  if (text === '') return { ok: false, reason: 'claude sent back an empty reply' };
  if (text.length > REVISE_MAX) return { ok: false, reason: `claude's reply was longer than ${REVISE_MAX} characters` };
  return { ok: true, text: maskSecrets(text, '[hidden]').text };
}

const oneLine = (s: string): string => maskSecrets(s.replace(/\s+/g, ' ').trim().slice(0, 200), '[hidden]').text;
