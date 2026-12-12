// Permission prompts become approval cards. Each step runs with a PermissionRequest hook (hook/permission-request.mjs)
// that posts the prompt here and blocks until Nick answers. Tested: a hook may block for as long as its `timeout`;
// if it overruns, Claude Code denies the tool and carries on. So the app always answers first: after `timeoutMs`
// it denies, and the runner ends the step as a question instead (see Runner). A plain ticket read is allowed at once
// (isTicketRead), with no card.

import { randomUUID } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PendingApproval } from '../core/job.js';

export interface ApprovalHandlers {
  /** A step asks permission. Return null to show it on the card, or a reason to deny it at once. */
  requested(jobId: string, approval: PendingApproval): string | null;
  /** Nick has not answered in time. The prompt has been denied. */
  timedOut(jobId: string, approval: PendingApproval): void;
}

/** Any other route the host wants on the same port (the dev host's control route). Return false if not handled. */
export type ExtraRoute = (req: IncomingMessage, res: ServerResponse, body: string) => boolean;

interface Pending {
  jobId: string;
  approval: PendingApproval;
  res: ServerResponse;
  timer: NodeJS.Timeout;
}

export type Decision = { behavior: 'allow' } | { behavior: 'deny'; message: string };

export class ApprovalServer {
  private readonly server: Server;
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly handlers: ApprovalHandlers,
    readonly timeoutMs: number,
    private readonly extra: ExtraRoute | null = null,
  ) {
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (d: Buffer) => (body += d.toString()));
      req.on('end', () => this.route(req, res, body));
    });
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
    if (isTicketRead(tool, input.tool_input ?? {})) return reply(res, { behavior: 'allow' });
    const approval: PendingApproval = { id: randomUUID().slice(0, 8), tool, summary: summarise(tool, input.tool_input ?? {}) };
    const refusal = this.handlers.requested(jobId, approval);
    if (refusal !== null) return reply(res, { behavior: 'deny', message: refusal });

    const timer = setTimeout(() => {
      if (this.settle(approval.id, { behavior: 'deny', message: 'Nick did not answer in time.' })) {
        this.handlers.timedOut(jobId, approval);
      }
    }, this.timeoutMs);
    this.pending.set(approval.id, { jobId, approval, res, timer });
    res.on('close', () => {
      // The hook went away (its session ended or was killed): nothing to answer any more.
      const p = this.pending.get(approval.id);
      if (p?.res === res) {
        clearTimeout(p.timer);
        this.pending.delete(approval.id);
      }
    });
  }

  private settle(id: string, decision: Decision): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    clearTimeout(p.timer);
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
 * (`get <KEY>`) and its comments (`comment query --issue-id <KEY>`: that command takes no positional key). Anything
 * else is a card.
 */
export function isTicketRead(tool: string, input: Record<string, unknown>): boolean {
  return tool === 'Bash' && TICKET_READ.test(String(input.command ?? ''));
}

const TICKET_READ = /^twg (?:jira workitem get [A-Z][A-Z0-9]*-\d+|jira workitem comment query --issue-id [A-Z][A-Z0-9]*-\d+|help)(?: [\w.,:=/@"'-]+)*$/;

/**
 * What the card shows: the command, the file or the URL the tool wants, whole. Nick approves what he can read, so it is
 * never cut (job-c2a323's card cut a command at 200 characters and hid the junctions it made); the card scrolls instead.
 */
export function summarise(tool: string, input: Record<string, unknown>): string {
  const detail = input.command ?? input.file_path ?? input.url ?? input.pattern ?? JSON.stringify(input);
  return `${tool}: ${String(detail)}`;
}
