// The app's Jira: Atlassian's twg CLI, signed in as Nick. The app holds no Jira credentials: twg keeps its own login,
// as gh does. Reads name their fields and let JQL filter (the t2 cost rules): never `description`, never a full view.
// The one exception, by Nick's request: Add a job's From Jira reads the description of each work item he ticks, once,
// to make its request (src/runner/workitems.ts's readWorkItem).

import type { Exec } from './exec.js';

/** Runs twg for plain JSON on stdout. Throws with what twg said when it fails. */
export async function twgJson(exec: Exec, args: string[]): Promise<unknown> {
  const r = await exec('twg', [...args, '-o', 'json', '--output-summary', 'none']);
  if (r.code !== 0) throw new Error(`twg ${args.slice(0, 3).join(' ')} failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return JSON.parse(r.stdout) as unknown;
}

/** A ticket as a JQL search returns it, with only the fields Up next reads. */
export interface TicketRow {
  key: string;
  summary: string;
  status: string;
  /** Blocker, Critical, Major, Normal or Minor; null when unset. */
  priority: string | null;
  assigneeId: string | null;
  created: string;
  /** NT tickets linked to it: the customer's side of the work. */
  linkedNt: string[];
}

interface RawIssue {
  key: string;
  summary?: string;
  status?: { name?: string };
  priority?: { name?: string } | null;
  assignee?: { accountId?: string } | null;
  created?: string;
  issuelinks?: { inwardIssue?: { key?: string }; outwardIssue?: { key?: string } }[];
}

const ROW_FIELDS = 'summary,status,priority,assignee,created,issuelinks';

function rowOf(i: RawIssue): TicketRow {
  const linked = (i.issuelinks ?? []).map((l) => (l.inwardIssue ?? l.outwardIssue)?.key ?? '').filter((k) => /^NT-\d+$/.test(k));
  return {
    key: i.key,
    summary: i.summary ?? '',
    status: i.status?.name ?? '',
    // Jira here has a priority named "Unset": it means none.
    priority: i.priority?.name && i.priority.name !== 'Unset' ? i.priority.name : null,
    assigneeId: i.assignee?.accountId ?? null,
    created: i.created ?? '',
    linkedNt: [...new Set(linked)],
  };
}

function issuesOf(out: unknown): RawIssue[] {
  const issues = (out as { data?: { issues?: RawIssue[] } }).data?.issues;
  if (!Array.isArray(issues)) throw new Error('twg gave no issues list');
  return issues;
}

/** The tickets a JQL query finds, in its order. */
export async function searchTickets(exec: Exec, jql: string, limit: number): Promise<TicketRow[]> {
  const out = await twgJson(exec, ['jira', 'workitem', 'query', '--jql', jql, '--fields', ROW_FIELDS, '--limit', String(limit)]);
  return issuesOf(out).map(rowOf);
}

/** Of these NT tickets, the open ones whose Agent Next Update has passed: a customer waiting on an update. */
export async function overdueNt(exec: Exec, keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const jql = `key in (${keys.join(', ')}) AND statusCategory != Done AND cf[14185] <= now()`;
  const out = await twgJson(exec, ['jira', 'workitem', 'query', '--jql', jql, '--fields', 'status', '--limit', String(keys.length)]);
  return new Set(issuesOf(out).map((i) => i.key));
}
