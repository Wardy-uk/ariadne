// Permission prompts become approval cards. Each step runs with a PermissionRequest hook (hook/permission-request.mjs)
// that posts the prompt here and blocks until Nick answers. Tested: a hook may block for as long as its `timeout`;
// if it overruns, Claude Code denies the tool and carries on. So the app always answers first: after `timeoutMs`
// it denies, and the runner ends the step as a question instead (see Runner). A plain ticket read (isTicketRead) and a
// GitHub search in Nick's orgs (isGitHubSearch) are allowed at once, with no card. Every other prompt is first decided by the runner (the safety check, and asking.ts's
// rules on what must reach Nick), and only becomes a card when it can't be.

import { randomUUID } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type PendingApproval, ranWithoutAsking } from '../core/job.js';
import { PAUSE_NUDGE_BEFORE_MS, nudgeDelayMs } from '../core/pause.js';

export interface ApprovalHandlers {
  /**
   * Before any card: answer the prompt at once, with no card, or return the card to show, with its reason and advice.
   * Must not reject.
   */
  decide(jobId: string, approval: PendingApproval, input: Record<string, unknown>): Promise<Decision | PendingApproval>;
  /** Show the card. Return null once it is shown, or a reason to deny the prompt at once instead. */
  requested(jobId: string, approval: PendingApproval): string | null;
  /** Nick has not answered in time. The prompt has been denied. */
  timedOut(jobId: string, approval: PendingApproval, waitedMs: number): void;
  /** A card has waited until 5 minutes before its timeout (once per card, never if it is answered first). */
  nudge?(jobId: string, approval: PendingApproval): void;
}

/** How long a card waits: a number, or a function read afresh each time a card is shown (the Options setting). */
export type ApprovalTimeout = number | (() => number);

/** Any other route the host wants on the same port (the dev host's control route). Return false if not handled. */
export type ExtraRoute = (req: IncomingMessage, res: ServerResponse, body: string) => boolean;

interface Pending {
  jobId: string;
  approval: PendingApproval;
  res: ServerResponse;
  timer: NodeJS.Timeout;
  nudgeTimer: NodeJS.Timeout | undefined;
}

export type Decision = { behavior: 'allow' } | { behavior: 'deny'; message: string };

export class ApprovalServer {
  private readonly server: Server;
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly handlers: ApprovalHandlers,
    private readonly timeoutSetting: ApprovalTimeout,
    private readonly extra: ExtraRoute | null = null,
  ) {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString()));
      req.on('end', () => this.route(req, res, body));
    });
  }

  /** How long the next card waits. */
  get timeoutMs(): number {
    return typeof this.timeoutSetting === 'function' ? this.timeoutSetting() : this.timeoutSetting;
  }

  listen(): Promise<number> {
    return new Promise((resolve) => {
      this.server.listen(0, '127.0.0.1', () => resolve((this.server.address() as AddressInfo).port));
    });
  }

  close(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, { behavior: 'deny', message: 'The work-loop app stopped.' });
    this.server.closeAllConnections();
    this.server.close();
  }

  /** Passes Nick's answer to the waiting hook. False if nothing is waiting under that id. */
  answer(id: string, allow: boolean): boolean {
    return this.settle(id, allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'Nick denied this.' });
  }

  private route(req: IncomingMessage, res: ServerResponse, body: string): void {
    const m = /^\/permission\/([\w-]+)$/.exec(req.url ?? '');
    if (req.method === 'POST' && m) return this.request(m[1] as string, body, res);
    if (this.extra?.(req, res, body)) return;
    res.writeHead(404).end();
  }

  private request(jobId: string, body: string, res: ServerResponse): void {
    let input: { tool_name?: string; tool_input?: Record<string, unknown> };
    try {
      input = JSON.parse(body) as typeof input;
    } catch {
      return reply(res, { behavior: 'deny', message: 'The hook sent something the app could not read.' });
    }
    const tool = input.tool_name ?? 'unknown tool';
    const toolInput = input.tool_input ?? {};
    if (isTicketRead(tool, toolInput) || isGitHubSearch(tool, toolInput)) return reply(res, { behavior: 'allow' });
    const approval = cardFor(randomUUID().slice(0, 8), tool, toolInput);
    let gone = false;
    res.on('close', () => {
      // The hook went away (its session ended or was killed): nothing to answer any more, and no card to show.
      gone = true;
      const p = this.pending.get(approval.id);
      if (p?.res === res) {
        clearTimeout(p.timer);
        clearTimeout(p.nudgeTimer);
        this.pending.delete(approval.id);
      }
    });
    void this.handlers.decide(jobId, approval, toolInput).then((outcome) => {
      if (gone || res.writableEnded) return;
      if ('behavior' in outcome) return reply(res, outcome);
      this.show(jobId, outcome, res);
    });
  }

  private show(jobId: string, approval: PendingApproval, res: ServerResponse): void {
    const refusal = this.handlers.requested(jobId, approval);
    if (refusal !== null) return reply(res, { behavior: 'deny', message: refusal });
    // Read once per card: a change to the setting applies from the next card.
    const timeoutMs = this.timeoutMs;
    const timer = setTimeout(() => {
      if (this.settle(approval.id, { behavior: 'deny', message: 'Nick did not answer in time.' })) {
        this.handlers.timedOut(jobId, approval, timeoutMs);
      }
    }, timeoutMs);
    // One warning, 5 minutes before the pause. settle clears it, so an answered card never nudges.
    // A pause sooner than that (only a test's, or a host's own number) has no 5 minutes to warn of.
    const nudgeTimer =
      timeoutMs < PAUSE_NUDGE_BEFORE_MS
        ? undefined
        : setTimeout(() => {
            if (this.pending.has(approval.id)) this.handlers.nudge?.(jobId, approval);
          }, nudgeDelayMs(timeoutMs));
    this.pending.set(approval.id, { jobId, approval, res, timer, nudgeTimer });
  }

  private settle(id: string, decision: Decision): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    clearTimeout(p.timer);
    clearTimeout(p.nudgeTimer);
    this.pending.delete(id);
    reply(p.res, decision);
    return true;
  }
}

function reply(res: ServerResponse, decision: Decision): void {
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(decision));
}

/**
 * A plain ticket read, which the app allows without a card. Every step asks before any twg command (twg writes to
 * Jira too), and ask beats allow, so a rule can't let the reads through. One twg read or help command, with words and
 * flags only: no operator, substitution, redirect or newline can join another command to it. The reads are a ticket
 * (`get <KEY>`), its comments (`comment query` with `--issue-id <KEY>` among its flags: that command takes no
 * positional key), and code search (`search-code`, read-only, for an investigation). Anything else is a card.
 */
export function isTicketRead(tool: string, input: Record<string, unknown>): boolean {
  const command = String(input.command ?? '');
  if (tool !== 'Bash' || !TICKET_READ.test(command)) return false;
  return !command.startsWith('twg jira workitem comment query') || / --issue-id[ =][A-Z][A-Z0-9]*-\d+( |$)/.test(command);
}

const TICKET_READ =
  /^twg (?:jira workitem get [A-Z][A-Z0-9]*-\d+|jira workitem comment query|search-code (?:search|file|dir|scan|overview)|help)(?: [\w.,:=/@"'-]+)*$/;

/** The GitHub orgs an investigation may search, read-only and with no card (isGitHubSearch). GitHub ignores case. */
export const GITHUB_ORGS = ['Wardy-uk', 'PropertyTechnology'] as const;

/**
 * A GitHub search in GITHUB_ORGS, which the app allows without a card. `gh` stays on the never-trust list (it merges
 * PRs too), so, as for twg, a rule can't let a search through. One `gh search code` or `gh search repos`, with words and
 * flags only (the same characters as a ticket read: nothing can be joined to it), and:
 * - at least one `--owner`, and every owner one of GITHUB_ORGS. `--owner` takes a comma list, so each name is checked;
 * - only the flags below, each with its value (checked against `gh search code --help` and `gh search repos --help`,
 *   gh 2.x). No `--repo`/`-R` or `--web`/`-w`, nor anything else;
 * - no `owner:`, `org:`, `user:` or `repo:` qualifier in the words: GitHub ORs repeated qualifiers, so one would widen
 *   the search past the orgs.
 * Quotes are taken out before the words are read, as the shell would (`"--owner=x"` is a flag to gh).
 */
export function isGitHubSearch(tool: string, input: Record<string, unknown>): boolean {
  const command = String(input.command ?? '');
  if (tool !== 'Bash' || !GITHUB_SEARCH.test(command)) return false;
  const words = command.split(' ').slice(3).map((w) => w.replace(/["']/g, ''));
  if (words.some((w) => WIDENS.test(w))) return false;
  const orgs = new Set(GITHUB_ORGS.map((o) => o.toLowerCase()));
  let owners = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as string;
    if (!word.startsWith('-')) continue;
    const eq = word.indexOf('=');
    const flag = eq === -1 ? word : word.slice(0, eq);
    if (!SEARCH_FLAGS.has(flag)) return false;
    const value = eq === -1 ? words[++i] : word.slice(eq + 1);
    if (value === undefined || value === '' || value.startsWith('-')) return false;
    if (flag === '--owner') {
      for (const owner of value.split(',')) {
        if (!orgs.has(owner.toLowerCase())) return false;
        owners++;
      }
    }
  }
  return owners > 0;
}

const GITHUB_SEARCH = /^gh search (?:code|repos)(?: [\w.,:=/@"'-]+)*$/;

/** Flags a search may take, each with a value: none of them widens it or does anything but shape the results. */
const SEARCH_FLAGS = new Set(['--owner', '--json', '--limit', '-L', '--language', '--filename', '--extension', '--match', '--sort', '--order']);

const WIDENS = /(?:^|[^a-z])(?:owner|org|user|repo):/i;

/**
 * A job's prompts in numbers, for `ctl approvals`: the cards Nick saw and what he said, and what ran without asking and
 * why. The measure of his brief: a typical job's cards should be only Jira writes and the plan and PR gates.
 */
export function tallyApprovals(records: { summary: string; answer: string | null }[]): string {
  const auto = records.filter((r) => ranWithoutAsking(r.answer) !== null);
  const cards = records.filter((r) => ranWithoutAsking(r.answer) === null);
  const count = (test: (answer: string | null) => boolean): number => cards.filter((r) => test(r.answer)).length;
  return [
    `cards shown: ${cards.length} (yes ${count((a) => a === 'allowed')}, no ${count((a) => a?.startsWith('denied') === true)}, ` +
      `timed out ${count((a) => a === 'timed out')}, waiting ${count((a) => a === null)})`,
    `ran without asking: ${auto.length}`,
    ...auto.map((r) => `  ${r.summary} -- because ${ranWithoutAsking(r.answer)}`),
  ].join('\n');
}

/** A prompt as a card: what the tool wants, and the step's own words for it when it gave some. The runner adds why. */
export function cardFor(id: string, tool: string, input: Record<string, unknown>): PendingApproval {
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  return { id, tool, summary: summarise(tool, input), ...(description ? { description } : {}) };
}

/**
 * What the card shows: the command, the file or the URL the tool wants, whole. Nick approves what he can read, so it is
 * never cut (job-c2a323's card cut a command at 200 characters and hid the junctions it made); the card scrolls instead.
 */
export function summarise(tool: string, input: Record<string, unknown>): string {
  const detail = input.command ?? input.file_path ?? input.url ?? input.pattern ?? JSON.stringify(input);
  return `${tool}: ${String(detail)}`;
}
