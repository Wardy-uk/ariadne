// The app's Jira writes, and the reads that draft them, through `twg api` (twg's own login) and Jira's REST API.
// Each write is made only after Nick approves it on the card, and each is read back: a status must hold, an internal
// note must come back internal. A note that comes back public is made internal at once, and the write fails loudly,
// so Nick hears before anything else happens (the 19 Nov incident).

import { randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JiraFacts } from '../core/jira.js';
import type { JiraWrite, Job } from '../core/job.js';
import type { Exec } from './exec.js';

/** Nurtur's Jira site (the t2 skill's cloudId). Not a secret: twg holds the login. */
export const JIRA_CLOUD_ID = '9357a1ba-0ad9-4ff0-964d-fad84dd30f96';
const API = `/ex/jira/${JIRA_CLOUD_ID}/rest/api/3`;

/** Worked on by Labs, a multi-select on NT, and its "yes" option. */
export const LABS_FIELD = 'customfield_15319';
export const LABS_YES = '14585';

interface Reply {
  status: number;
  body: unknown;
}

/** One REST call. The body goes through a file, so no ticket text is ever on a command line. */
export async function jiraApi(exec: Exec, method: string, path: string, body?: unknown): Promise<Reply> {
  const args = ['api', '-X', method, `${API}${path}`, '-H', 'Content-Type: application/json', '-o', 'json', '--output-summary', 'none'];
  // One file of its own, never a folder: the app deletes nothing recursively but the PR step's temp folder.
  const file = body === undefined ? null : join(tmpdir(), `work-loop-jira-${randomUUID()}.json`);
  if (file !== null) {
    writeFileSync(file, JSON.stringify(body), { flag: 'wx' });
    args.splice(4, 0, '--input', file);
  }
  try {
    const r = await exec('twg', args);
    let reply: Reply;
    try {
      const data = (JSON.parse(r.stdout) as { data?: { status?: number; body?: unknown } }).data;
      reply = { status: data?.status ?? (r.code === 0 ? 200 : 0), body: data?.body ?? null };
    } catch {
      throw new Error(`twg api ${method} ${path} failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
    }
    if (reply.status < 200 || reply.status >= 300) throw new Error(`Jira said ${reply.status} to ${method} ${path}: ${errorText(reply.body)}`);
    return reply;
  } finally {
    if (file !== null) unlinkSync(file);
  }
}

function errorText(body: unknown): string {
  const b = body as { errorMessages?: string[]; errors?: Record<string, string> } | null;
  const parts = [...(b?.errorMessages ?? []), ...Object.entries(b?.errors ?? {}).map(([k, v]) => `${k}: ${v}`)];
  return parts.join('; ') || JSON.stringify(body).slice(0, 200);
}

/** Jira's document format: paragraphs on blank lines, line breaks inside them, and links. */
export function adf(text: string): object {
  const inline = (line: string): object[] =>
    line
      .split(/(https?:\/\/\S+)/)
      .filter((part) => part !== '')
      .map((part) => (/^https?:\/\//.test(part) ? { type: 'text', text: part, marks: [{ type: 'link', attrs: { href: part } }] } : { type: 'text', text: part }));
  const paragraphs = text
    .trim()
    .split(/\n\s*\n/)
    .map((p) => ({
      type: 'paragraph',
      content: p.split('\n').flatMap((line, i) => [...(i > 0 ? [{ type: 'hardBreak' }] : []), ...inline(line)]),
    }));
  return { type: 'doc', version: 1, content: paragraphs };
}

export async function jiraMe(exec: Exec): Promise<JiraFacts['me']> {
  const me = (await jiraApi(exec, 'GET', '/myself')).body as { accountId: string; displayName: string };
  return { accountId: me.accountId, name: me.displayName };
}

interface IssueBody {
  key: string;
  fields: {
    status?: { name?: string };
    assignee?: { accountId?: string } | null;
    issuelinks?: { inwardIssue?: { key?: string }; outwardIssue?: { key?: string } }[];
    [LABS_FIELD]?: { id?: string }[] | null;
  };
}

/** What a moment's writes are drafted from: one read of the job's ticket, named fields only. */
export async function readFacts(exec: Exec, job: Job, me: JiraFacts['me']): Promise<JiraFacts> {
  const key = job.ticketKey ?? '';
  if (/^NT-\d+$/.test(key)) return { me, nd: null, nts: [key] };
  if (!/^ND-\d+$/.test(key)) return { me, nd: null, nts: [] };
  const issue = (await jiraApi(exec, 'GET', `/issue/${key}?fields=status,assignee,issuelinks`)).body as IssueBody;
  const nts = (issue.fields.issuelinks ?? []).map((l) => (l.inwardIssue ?? l.outwardIssue)?.key ?? '').filter((k) => /^NT-\d+$/.test(k));
  return {
    me,
    nd: { key, status: issue.fields.status?.name ?? '', assigneeId: issue.fields.assignee?.accountId ?? null },
    nts: [...new Set(nts)],
  };
}

/** Nurtur Product, on NT tickets: which product a customer's ticket is about. */
export const PRODUCT_FIELD = 'customfield_13183';

/**
 * The Nurtur Product a ticket is about: its own, or for an ND ticket the first its linked NTs name. Null when none
 * says. "Not A Nurtur Product" counts as none.
 */
export async function ticketProduct(exec: Exec, key: string): Promise<string | null> {
  if (!/^(ND|NT)-\d+$/.test(key)) return null;
  const read = async (k: string, fields: string): Promise<IssueBody & { fields: { [PRODUCT_FIELD]?: { value?: string } | null } }> =>
    (await jiraApi(exec, 'GET', `/issue/${k}?fields=${fields}`)).body as IssueBody & { fields: { [PRODUCT_FIELD]?: { value?: string } | null } };
  const productOf = (i: { fields: { [PRODUCT_FIELD]?: { value?: string } | null } }): string | null => {
    const v = i.fields[PRODUCT_FIELD]?.value ?? null;
    return v && v !== 'Not A Nurtur Product' ? v : null;
  };
  const issue = await read(key, key.startsWith('ND-') ? `${PRODUCT_FIELD},issuelinks` : PRODUCT_FIELD);
  const own = productOf(issue);
  if (own || key.startsWith('NT-')) return own;
  const nts = (issue.fields.issuelinks ?? []).map((l) => (l.inwardIssue ?? l.outwardIssue)?.key ?? '').filter((k) => /^NT-\d+$/.test(k));
  for (const nt of [...new Set(nts)].slice(0, 3)) {
    const p = productOf(await read(nt, PRODUCT_FIELD));
    if (p) return p;
  }
  return null;
}

/** Makes one approved write and reads it back. Returns what happened; throws with why it failed. */
export async function writeJira(exec: Exec, w: JiraWrite): Promise<string> {
  switch (w.kind) {
    case 'assign':
      await jiraApi(exec, 'PUT', `/issue/${w.ticket}/assignee`, { accountId: w.value });
      return 'assigned';
    case 'transition':
      return transition(exec, w.ticket, w.value, w.comment);
    case 'internal-note':
      return internalNote(exec, w.ticket, w.value);
    case 'labs':
      return workedOnByLabs(exec, w.ticket);
    case 'read':
      throw new Error('a read is not a write');
  }
}

async function statusOf(exec: Exec, key: string): Promise<string> {
  return ((await jiraApi(exec, 'GET', `/issue/${key}?fields=status`)).body as IssueBody).fields.status?.name ?? '';
}

async function transition(exec: Exec, key: string, status: string, comment: string | null): Promise<string> {
  const offered = ((await jiraApi(exec, 'GET', `/issue/${key}/transitions`)).body as { transitions: { id: string; name: string; to: { name: string } }[] }).transitions;
  const t = offered.find((x) => x.to.name.toLowerCase() === status.toLowerCase());
  if (!t) {
    throw new Error(`${key} can't move to ${status} from ${await statusOf(exec, key)}; it offers ${offered.map((x) => x.to.name).join(', ') || 'nothing'}`);
  }
  await jiraApi(exec, 'POST', `/issue/${key}/transitions`, {
    transition: { id: t.id },
    ...(comment ? { update: { comment: [{ add: { body: adf(comment) } }] } } : {}),
  });
  // The order of writes ends by re-reading the status: an automation may have moved it straight back.
  const now = await statusOf(exec, key);
  if (now.toLowerCase() !== status.toLowerCase()) throw new Error(`${key} was moved to ${status}, but now reads ${now}`);
  return `moved to ${now}${comment ? ', with the comment' : ''}`;
}

interface CommentBody {
  id: string;
  jsdPublic?: boolean;
}

async function internalNote(exec: Exec, key: string, text: string): Promise<string> {
  // Internal through the JSM property, never through a visibility role: a role restriction stays public on JSM.
  const created = (
    await jiraApi(exec, 'POST', `/issue/${key}/comment`, { body: adf(text), properties: [{ key: 'sd.public.comment', value: { internal: true } }] })
  ).body as CommentBody;
  const readBack = async (): Promise<boolean | undefined> =>
    ((await jiraApi(exec, 'GET', `/issue/${key}/comment/${created.id}?expand=properties`)).body as CommentBody).jsdPublic;
  const isPublic = await readBack();
  if (isPublic === false) return `internal note ${created.id} added, read back as internal`;
  // Public, or Jira wouldn't say: make it internal now, then tell Nick before anything else is written.
  await jiraApi(exec, 'PUT', `/comment/${created.id}/properties/sd.public.comment`, { internal: true });
  const after = await readBack();
  const state = after === false ? 'It has now been made internal' : 'It is STILL PUBLIC: make it internal in Jira now';
  throw new Error(
    `THE NOTE ON ${key} CAME BACK PUBLIC (comment ${created.id}, jsdPublic ${String(isPublic)}). ${state}. The customer may have had it by email: tell the Customer Care owner.`,
  );
}

async function workedOnByLabs(exec: Exec, key: string): Promise<string> {
  const has = async (): Promise<boolean> =>
    (((await jiraApi(exec, 'GET', `/issue/${key}?fields=${LABS_FIELD}`)).body as IssueBody).fields[LABS_FIELD] ?? []).some((o) => o.id === LABS_YES);
  if (await has()) return 'Worked on by Labs was already yes';
  await jiraApi(exec, 'PUT', `/issue/${key}`, { update: { [LABS_FIELD]: [{ add: { id: LABS_YES } }] } });
  if (!(await has())) throw new Error(`Worked on by Labs was set on ${key}, but doesn't read back as yes`);
  return 'Worked on by Labs set to yes';
}
