// The app's own PR steps. GitHub, cloud Azure DevOps or on-premises TFS is decided per repo from the URL of its PR
// remote (repos.json `prRemote`, origin by default), each time it is used.
// open-pr commits what the builder left uncommitted, pushes the branch and opens the PR. On an on-premises TFS neither
// gh nor az reaches it, so after the push the app makes the PR itself through TFS's Git REST API, with the credential
// git holds for the remote (`git credential fill`, in memory for that call only); when it can't, it gives TFS's own
// create-PR page and says why.
// check-pr only reads: is the branch on the remote, and is a PR already open from it?
// readPrMerge only reads too: can the open PR still merge into its trunk, and if not, which files conflict?

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Job, type PrChecks, type PrState, isSha } from '../core/job.js';
import { GIT_NO_PROMPT } from '../core/gitlogin.js';
import { prTitleEnding, siblingNote } from '../core/multirepo.js';
import { repoTestLines } from '../core/repotests.js';
import {
  type PrHost,
  chooseApiVersion,
  cutDescription,
  maskSecrets,
  prHostOf,
  tfsApiBase,
  tfsCreatePrUrl,
  tfsPrApiUrl,
  tfsPrLink,
  tfsWebUrl,
} from '../core/tfs.js';
import type { Workspace } from '../store/store.js';
import { type Exec, run } from './exec.js';
import { readHandover } from './handover.js';
import { fetchTrunk, remoteUrlOf, trunkRef } from './repos.js';

export type { PrHost };

export function hostOf(url: string): PrHost | null {
  return prHostOf(url);
}

/** The PR remote's host and its URL (as configured, when an `insteadOf` rule points it elsewhere). */
export async function remoteHost(exec: Exec, w: Workspace, remote = 'origin'): Promise<{ host: PrHost; url: string }> {
  const url = await remoteUrlOf(exec, w.worktree, remote);
  const host = hostOf(url);
  if (host === null) throw new Error(`can't tell GitHub from Azure DevOps or TFS for ${remote} ${url}`);
  return { host, url };
}

/** The PR is built from the job's handover files. Any of them may be missing: the PR still opens. */
export interface PrHandover {
  /** The builder's summary.md: `# <title>`, then a few lines on what changed. */
  summary: string | null;
  doneWhen: string | null;
  findings: string | null;
}

/** GitHub cuts titles at 72; Nick's limit is under 70. */
export const TITLE_MAX = 69;

const firstLine = (text: string): string => text.split(/\r?\n/)[0]?.trim() ?? '';

/** `# <title>` from the top of summary.md, or null. */
function summaryTitle(summary: string | null): string | null {
  const m = /^\s*#\s+(.+?)\s*$/m.exec(summary ?? '');
  return m?.[1] ?? null;
}

/** Cuts at the last word that fits, with an ellipsis, so the title stays under 70 characters. */
export function shorten(text: string, max = TITLE_MAX): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:-]+$/, '')}…`;
}

/** The ticket key, then the builder's title from summary.md, or else the request's first line. Under 70 characters. */
export function prTitle(job: Job, summary: string | null, max = TITLE_MAX): string {
  const text = summaryTitle(summary) ?? firstLine(job.request);
  const title = job.ticketKey && !text.includes(job.ticketKey) ? `${job.ticketKey}: ${text}` : text;
  return shorten(title, max);
}

export interface Finding {
  number: number;
  title: string;
  status: 'open' | 'cleared';
}

/** The findings' headings, `## 1. <what is wrong> (open|cleared)`, as the method's review and recheck write them. */
export function parseFindings(findings: string): Finding[] {
  const out: Finding[] = [];
  for (const m of findings.matchAll(/^#{2,3}\s+(\d+)\.\s+(.+?)\s*\((open|cleared)\)\s*$/gim)) {
    out.push({ number: Number(m[1]), title: m[2] ?? '', status: (m[3] ?? '').toLowerCase() as Finding['status'] });
  }
  return out;
}

/** The reviewer's last `Tests: <command> <result>` line, or null. */
export function parseTests(findings: string): string | null {
  let last: string | null = null;
  for (const m of findings.matchAll(/^[\s*_>-]*tests[\s*_]*:[\s*_]*(.+?)\s*$/gim)) last = m[1] ?? null;
  return last;
}

/** Drops a leading `# Heading` line: the PR puts its own heading over each part. */
function withoutHeading(text: string): string {
  return text.trim().replace(/^#\s+.*(\r?\n)+/, '').trim();
}

function reviewSection(openFindings: number, findings: string | null): string {
  if (findings === null) return 'No review record (findings.md was missing).';
  const all = parseFindings(findings);
  const cleared = all.filter((f) => f.status === 'cleared');
  const lines: string[] = [];
  if (openFindings > 0) {
    lines.push(`**${openFindings} finding(s) left open.** Nick chose to open the PR anyway. The reviewer's findings:`);
    lines.push(findings.trim());
    return lines.join('\n\n');
  }
  if (all.length === 0) return 'Passed the independent review with no findings.';
  lines.push(`Passed the independent review. ${cleared.length} finding(s) raised and fixed, each cleared by a fresh reviewer:`);
  lines.push(cleared.map((f) => `${f.number}. ${f.title}`).join('\n'));
  return lines.join('\n\n');
}

export function prBody(job: Job, openFindings: number, h: PrHandover): string {
  const parts: string[] = [];
  // The builder's summary, with the request under it; with no summary, the request is the summary.
  parts.push(h.summary ? withoutHeading(h.summary) : job.request.trim());
  const meta = [...(h.summary ? [`**Request:** ${firstLine(job.request)}`] : [])];
  if (job.ticketKey) meta.push(`**Ticket:** ${job.ticketKey}`);
  if (meta.length > 0) parts.push(meta.join('\n'));
  parts.push(`## Done when\n\n${h.doneWhen ? withoutHeading(h.doneWhen) : 'done-when.md was missing.'}`);
  parts.push(`## Review\n\n${reviewSection(openFindings, h.findings)}`);
  // A multi-repo job: one line per repo, so a repo with no test command says "not run" for itself and no other. A single repo's is as it was.
  const perRepo = job.repoTests ?? [];
  if (perRepo.length > 0) {
    parts.push(`## Tests\n\n${repoTestLines(perRepo, h.findings).map((l) => `- ${l}`).join('\n')}`);
  } else {
    const tests = h.findings === null ? null : parseTests(h.findings);
    parts.push(`## Tests\n\n${tests ?? 'The review recorded no test run.'}`);
  }
  parts.push('Opened by ARIADNE.');
  return parts.join('\n\n');
}

/** The PR's title and description, from the job's handover files. */
export function prText(w: Workspace, job: Job, openFindings: number): { title: string; body: string } {
  const h: PrHandover = {
    summary: readHandover(w.worktree, 'summary.md'),
    doneWhen: readHandover(w.worktree, 'done-when.md'),
    findings: readHandover(w.worktree, 'findings.md'),
  };
  return { title: prTitle(job, h.summary), body: prBody(job, openFindings, h) };
}

/**
 * One repo's PR of a job across repos (D41, MR7), from the handover files in the JOB folder (a multi-repo job's worktrees hold none):
 * the title ends "(n of m: <repo>)", and the body opens with the order and the sibling repos named in words (links to the others
 * go on the card, never in a body). `names` are the repos in merge order and `index` is this one's place. Its Tests section is its own
 * repo's line: "not run" is only ever said for the repo it is true of.
 */
export function repoPrText(handoverFolder: string, job: Job, openFindings: number, names: readonly string[], index: number): { title: string; body: string } {
  const h: PrHandover = {
    summary: readHandover(handoverFolder, 'summary.md'),
    doneWhen: readHandover(handoverFolder, 'done-when.md'),
    findings: readHandover(handoverFolder, 'findings.md'),
  };
  const repo = names[index] ?? '';
  const ending = prTitleEnding(index + 1, names.length, repo);
  const own = (job.repoTests ?? []).filter((t) => t.repo.toLowerCase() === repo.toLowerCase());
  const title = `${prTitle(job, h.summary, Math.max(20, TITLE_MAX - ending.length - 1))} ${ending}`;
  const body = prBody(own.length > 0 ? { ...job, repoTests: own } : job, openFindings, h);
  return { title, body: `${siblingNote(names, index)}\n\n${body}` };
}

/** What a TFS PR attempt gave: the PR's own link, or why not (one line, no secret). */
export type TfsPrResult = { ok: true; prUrl: string } | { ok: false; why: string };

const TFS_TIMEOUT_MS = 30_000;

/**
 * Makes the PR on an on-premises TFS through its Git REST API, never throwing. The login is whatever git holds for the
 * remote, asked for here (`git credential fill`, prompts off) and kept in local variables for these two requests: a
 * Basic header to the remote's own host, never written anywhere, never passed to `git credential approve` or `reject`,
 * and hidden from every reason. Two requests: an OPTIONS read for the api-version the server takes, then the one POST,
 * the only write. No reviewers, no work items. Any failure is a `why`; the branch has already been pushed.
 */
export async function createTfsPr(exec: Exec, w: Workspace, remoteUrl: string, title: string, body: string): Promise<TfsPrResult> {
  let secrets: string[] = [];
  const fail = (why: string): TfsPrResult => ({ ok: false, why: maskSecrets(why, secrets) });
  try {
    const web = new URL(tfsWebUrl(remoteUrl));
    const asked = ['protocol=' + web.protocol.replace(':', ''), 'host=' + web.host];
    const user = new URL(remoteUrl.trim()).username;
    if (user !== '') asked.push('username=' + decodeURIComponent(user));
    const filled = await exec('git', ['credential', 'fill'], {
      cwd: w.worktree,
      env: { ...process.env, ...GIT_NO_PROMPT },
      input: asked.join('\n') + '\n\n',
    });
    const fields = new Map<string, string>();
    if (filled.code === 0) {
      for (const line of filled.stdout.split(/\r?\n/)) {
        const eq = line.indexOf('=');
        if (eq > 0) fields.set(line.slice(0, eq), line.slice(eq + 1));
      }
    }
    const password = fields.get('password') ?? '';
    const username = fields.get('username') ?? '';
    if (password === '' || username === '') return fail(`git has no saved login for ${web.host}`);
    const encoded = Buffer.from(`${username}:${password}`).toString('base64');
    secrets = [password, encoded];
    const headers = { Authorization: `Basic ${encoded}`, Accept: 'application/json' };
    // Never follow a redirect with the header: it goes to the remote's host only.
    const send = (url: string, init: RequestInit) => fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TFS_TIMEOUT_MS) });

    const options = await send(`${tfsApiBase(remoteUrl)}/_apis/git`, { method: 'OPTIONS', headers });
    const optionsText = await options.text();
    if (options.status === 401) return fail('TFS refused the login (401)');
    if (options.status === 403) return fail("the account can't create PRs on this repo (403)");
    const version = options.ok ? chooseApiVersion(optionsText) : null;
    if (version === null) return fail(`TFS didn't say which API version it takes (${options.status})`);

    const description = cutDescription(body).text;
    const created = await send(`${tfsPrApiUrl(remoteUrl)}?api-version=${encodeURIComponent(version)}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceRefName: `refs/heads/${w.branch}`,
        targetRefName: `refs/heads/${w.baseBranch}`,
        title,
        description,
      }),
    });
    const text = await created.text();
    let reply: { pullRequestId?: unknown; message?: unknown } = {};
    try {
      reply = (JSON.parse(text) ?? {}) as typeof reply;
    } catch {
      /* not JSON: the status decides */
    }
    if (created.status === 401) return fail('TFS refused the login (401)');
    if (created.status === 403) return fail("the account can't create PRs on this repo (403)");
    if (created.status !== 200 && created.status !== 201) {
      const said = typeof reply.message === 'string' ? reply.message : text;
      return fail(`TFS refused the PR (${created.status}): ${said}`);
    }
    if (typeof reply.pullRequestId !== 'number' || !Number.isInteger(reply.pullRequestId)) return fail('TFS gave no PR id');
    return { ok: true, prUrl: tfsPrLink(remoteUrl, reply.pullRequestId) };
  } catch (e) {
    return fail(`couldn't reach TFS: ${e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.message) : String(e)}`);
  }
}

/**
 * Opens the PR on the repo's PR remote (origin by default) and returns its URL. On an on-premises TFS it pushes the
 * branch, then makes the PR through TFS's REST API (`createTfsPr`) and returns its own link; when that can't be done it
 * returns TFS's create-PR page for the branch with `fallbackWhy`, the reason in one line. The other hosts never set it.
 */
export async function openPr(
  exec: Exec,
  w: Workspace,
  job: Job,
  pushBranch: boolean,
  openFindings: number,
  remote = 'origin',
  /** A job across repos gives each repo's own title and body (`repoPrText`); a single repo's come from its worktree's handover files. */
  text?: { title: string; body: string },
): Promise<{ prUrl: string; fallbackWhy?: string }> {
  const { host, url: remoteUrl } = await remoteHost(exec, w, remote);
  const { title, body } = text ?? prText(w, job, openFindings);
  await run(exec, 'git', ['add', '-A'], w.worktree);
  if ((await run(exec, 'git', ['status', '--porcelain'], w.worktree)) !== '') {
    await run(exec, 'git', ['commit', '-m', title], w.worktree);
  }
  if (pushBranch) await run(exec, 'git', ['push', '-u', remote, w.branch], w.worktree);

  if (host === 'tfs') {
    const made = await createTfsPr(exec, w, remoteUrl, title, body);
    if (made.ok) return { prUrl: made.prUrl };
    return { prUrl: tfsCreatePrUrl(remoteUrl, w.branch, w.baseBranch), fallbackWhy: made.why };
  }

  if (host === 'github') {
    const out = await run(
      exec,
      'gh',
      ['pr', 'create', '--head', w.branch, '--base', w.baseBranch, '--title', title, '--body', body],
      w.worktree,
    );
    const url = out.split(/\r?\n/).reverse().find((l) => /^https?:\/\//.test(l.trim()));
    if (!url) throw new Error(`gh pr create gave no PR link: ${out.slice(0, 200)}`);
    return { prUrl: url.trim() };
  }

  // Azure DevOps: az is a .cmd on Windows, so it runs through cmd. Title and description go in files
  // (az reads "@file" for any argument), so no text from the job is parsed by cmd.
  const dir = mkdtempSync(join(tmpdir(), 'work-loop-pr-'));
  try {
    writeFileSync(join(dir, 'title.txt'), title);
    writeFileSync(join(dir, 'description.md'), body);
    const out = await az(exec, w.worktree, [
      'repos', 'pr', 'create', '--source-branch', w.branch, '--target-branch', w.baseBranch,
      '--title', `@${join(dir, 'title.txt')}`, '--description', `@${join(dir, 'description.md')}`, '--output', 'json',
    ]);
    return { prUrl: azPrUrl(JSON.parse(out) as AzPr) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * TFS can't be asked for an open PR, so there a pushed branch gives no link: the pr-found card then carries on with
 * open-pr, without a push, which makes the PR (or gives the create-PR link).
 */
export async function checkPr(exec: Exec, w: Workspace, remote = 'origin'): Promise<{ branchPushed: boolean; prUrl: string | null }> {
  const { host } = await remoteHost(exec, w, remote);
  const heads = await run(exec, 'git', ['ls-remote', '--heads', remote, w.branch], w.worktree);
  const branchPushed = heads !== '';
  if (!branchPushed || host === 'tfs') return { branchPushed, prUrl: null };
  if (host === 'github') {
    const out = await run(exec, 'gh', ['pr', 'list', '--head', w.branch, '--state', 'open', '--json', 'url'], w.worktree);
    const prs = JSON.parse(out || '[]') as { url: string }[];
    return { branchPushed, prUrl: prs[0]?.url ?? null };
  }
  const out = await az(exec, w.worktree, ['repos', 'pr', 'list', '--source-branch', w.branch, '--status', 'active', '--output', 'json']);
  const prs = JSON.parse(out || '[]') as AzPr[];
  return { branchPushed, prUrl: prs[0] ? azPrUrl(prs[0]) : null };
}

/**
 * Whether a PR has merged, and its merge commit: `gh pr view <url> --json state,mergeCommit`. GitHub only (Azure DevOps
 * PRs aren't read yet). Throws with why when gh fails, or a merged PR gives no merge commit.
 */
export async function prMergeState(exec: Exec, cwd: string | undefined, url: string): Promise<{ merged: boolean; sha: string | null }> {
  if (hostOf(url) !== 'github') throw new Error(`only GitHub PRs can be read for their merge, not ${url}`);
  // `--` so a URL can never be read as an option.
  const out = await run(exec, 'gh', ['pr', 'view', '--json', 'state,mergeCommit', '--', url], cwd);
  const pr = JSON.parse(out || '{}') as { state?: unknown; mergeCommit?: { oid?: unknown } | null };
  if (pr.state !== 'MERGED') return { merged: false, sha: null };
  const sha = pr.mergeCommit?.oid;
  if (typeof sha !== 'string' || !isSha(sha)) throw new Error(`gh says ${url} is merged, but gives no merge commit`);
  return { merged: true, sha };
}

/** A GitHub PR's description, as `gh pr view --json body` has it. Reads only. Throws with why when gh fails or the PR isn't on GitHub. */
export async function prBodyOf(exec: Exec, cwd: string | undefined, url: string): Promise<string> {
  if (hostOf(url) !== 'github') throw new Error(`only GitHub PRs can be read for their description, not ${url}`);
  const out = await run(exec, 'gh', ['pr', 'view', '--json', 'body', '--', url], cwd);
  const body = (JSON.parse(out || '{}') as { body?: unknown }).body;
  return typeof body === 'string' ? body : '';
}

/** The merge commit of a merged PR, or why it can't be read. */
export async function mergeShaOf(exec: Exec, cwd: string | undefined, url: string): Promise<string> {
  const state = await prMergeState(exec, cwd, url);
  if (!state.merged || state.sha === null) throw new Error(`${url} isn't merged on GitHub yet, so there is no merge commit to deploy`);
  return state.sha;
}

export type MergeState = 'mergeable' | 'conflicts' | 'unknown';

/** `gh pr view --json mergeable,mergeStateStatus`: CONFLICTING (or a DIRTY merge state) conflicts; UNKNOWN is still being worked out. */
export function githubMergeState(view: { mergeable?: string; mergeStateStatus?: string }): MergeState {
  const mergeable = (view.mergeable ?? '').toUpperCase();
  if (mergeable === 'CONFLICTING' || (view.mergeStateStatus ?? '').toUpperCase() === 'DIRTY') return 'conflicts';
  if (mergeable === 'MERGEABLE') return 'mergeable';
  return 'unknown';
}

/** `az repos pr show`'s mergeStatus: conflicts conflicts; queued and notSet are still being worked out; anything else doesn't conflict. */
export function azureMergeState(pr: { mergeStatus?: string }): MergeState {
  const status = (pr.mergeStatus ?? 'notSet').toLowerCase();
  if (status === 'conflicts') return 'conflicts';
  if (status === 'queued' || status === 'notset') return 'unknown';
  return 'mergeable';
}

/** The PR's id from an Azure DevOps PR link (`.../pullrequest/<id>`), or null. */
export function azurePrId(prUrl: string): string | null {
  return /\/pullrequest\/(\d+)(?:[/?#]|$)/i.exec(prUrl)?.[1] ?? null;
}

/**
 * The conflicted files from `git merge-tree --write-tree --name-only --no-messages`: the lines after the tree id, up
 * to the first blank line, each once.
 */
export function parseMergeTree(stdout: string): string[] {
  const lines = stdout.split(/\r?\n/).slice(1);
  const end = lines.findIndex((l) => l.trim() === '');
  return [...new Set((end === -1 ? lines : lines.slice(0, end)).map((l) => l.trim()).filter((l) => l !== ''))];
}

/**
 * The files the job's branch and its trunk both changed in ways that conflict, worked out locally: neither CLI names
 * them. Fetches the trunk (into the local repo only), then merges in memory with `git merge-tree` (git 2.38+), which
 * touches neither the worktree nor the index. Exit 1 means conflicts; exit 0 merges cleanly, so []. A failed fetch or
 * any other answer is null: couldn't tell, which is not the same as merging cleanly.
 */
export async function conflictFiles(exec: Exec, w: Workspace, remote = 'origin'): Promise<string[] | null> {
  try {
    await fetchTrunk(exec, w.worktree, w.baseBranch, remote);
  } catch {
    return null;
  }
  const r = await exec('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', trunkRef(w.baseBranch, remote)], {
    cwd: w.worktree,
  }).catch(() => null);
  if (r?.code === 1) return parseMergeTree(r.stdout);
  return r?.code === 0 ? [] : null;
}

/** `gh pr view --json state,isDraft`: OPEN (or a draft), CLOSED or MERGED. A missing state reads as open. */
export function githubPrState(view: { state?: string; isDraft?: boolean }): PrState {
  const state = (view.state ?? 'OPEN').toUpperCase();
  if (state === 'MERGED') return 'merged';
  if (state === 'CLOSED') return 'closed';
  return view.isDraft === true ? 'draft' : 'open';
}

/**
 * `gh pr checks --required --json name,bucket`: each check's bucket is pass, fail, pending, skipping or cancel. A
 * skipped check counts as passed (GitHub merges past it), a cancelled one as failed; anything else as still running.
 */
export function parseChecks(json: string): PrChecks {
  const rows = JSON.parse(json || '[]') as { name?: unknown; bucket?: unknown }[];
  const checks: PrChecks = { total: 0, passed: 0, pending: [], failed: [] };
  for (const row of Array.isArray(rows) ? rows : []) {
    const name = typeof row.name === 'string' && row.name ? row.name : 'a check';
    const bucket = typeof row.bucket === 'string' ? row.bucket.toLowerCase() : '';
    checks.total++;
    if (bucket === 'pass' || bucket === 'skipping') checks.passed++;
    else if (bucket === 'fail' || bucket === 'cancel') checks.failed.push(name);
    else checks.pending.push(name);
  }
  return checks;
}

/** What gh says when a PR has no (required) checks at all: it exits 1, and that is 0 of 0, passed. */
const NO_CHECKS = /no (?:required )?checks reported/i;

/**
 * The PR's checks: `gh pr checks --required --json name,bucket -- <url>`. gh exits 8 while checks are pending, with the
 * JSON all the same; with no required checks it exits 1 saying so. A repo with no branch protection never has any, so
 * its red CI would read as 0 of 0, passed (PR #110, 23 Dec 2026): with none required, every check the PR has is read
 * instead. A repo with no CI at all still reads 0 of 0. Only reads. Throws with why on anything else.
 */
export async function readChecks(exec: Exec, cwd: string | undefined, prUrl: string): Promise<PrChecks> {
  const required = await readChecksWith(exec, cwd, prUrl, true);
  return required ?? (await readChecksWith(exec, cwd, prUrl, false)) ?? { total: 0, passed: 0, pending: [], failed: [] };
}

/** One `gh pr checks` read, of the required checks or of all of them; null when gh says there are none to read. */
async function readChecksWith(exec: Exec, cwd: string | undefined, prUrl: string, requiredOnly: boolean): Promise<PrChecks | null> {
  const args = ['pr', 'checks', ...(requiredOnly ? ['--required'] : []), '--json', 'name,bucket', '--', prUrl];
  const r = await exec('gh', args, cwd === undefined ? {} : { cwd });
  const out = r.stdout.trim();
  if (out.startsWith('[')) {
    const checks = parseChecks(out);
    return requiredOnly && checks.total === 0 ? null : checks;
  }
  if (NO_CHECKS.test(`${r.stderr}\n${r.stdout}`)) return null;
  throw new Error(`gh pr checks failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
}

/** What one read of an open PR found. */
export interface PrReading {
  state: MergeState;
  files: string[];
  /** The PR's state; Azure DevOps PRs read as open (only GitHub PRs merge from the app). */
  pr: PrState;
  /** Its required checks (GitHub), or null when they couldn't be read, and for Azure DevOps. */
  checks: PrChecks | null;
  /**
   * The host said it conflicts, but the trunk, fetched just now, merges into the branch cleanly in memory. Right after
   * a push (Bring up to date) GitHub can answer with its old CONFLICTING before it works the merge out again (PR #20,
   * 12 Dec 2026): such a read is read again rather than kept.
   */
  locallyClean: boolean;
}

/**
 * Whether the job's PR can merge into its trunk, and on a conflict, the files; on GitHub, the PR's state and its
 * required checks too. Only reads: `gh pr view` and `gh pr checks`, or `az repos pr show`, then a fetch and an
 * in-memory merge in the local repo. Nothing is written to the host. On an on-premises TFS nothing is asked of the
 * host at all: the fetch and the in-memory merge alone say it (files conflict, none merge, or couldn't tell).
 */
export async function readPrMerge(exec: Exec, w: Workspace, prUrl: string, remote = 'origin'): Promise<PrReading> {
  const { host } = await remoteHost(exec, w, remote);
  if (host === 'tfs') {
    const files = await conflictFiles(exec, w, remote);
    const state: MergeState = files === null ? 'unknown' : files.length > 0 ? 'conflicts' : 'mergeable';
    return { state, files: files ?? [], pr: 'open', checks: null, locallyClean: false };
  }
  let state: MergeState;
  let pr: PrState = 'open';
  let checks: PrChecks | null = null;
  if (host === 'github') {
    const out = await run(exec, 'gh', ['pr', 'view', prUrl, '--json', 'state,isDraft,mergeable,mergeStateStatus'], w.worktree);
    const view = JSON.parse(out || '{}') as { state?: string; isDraft?: boolean; mergeable?: string; mergeStateStatus?: string };
    state = githubMergeState(view);
    pr = githubPrState(view);
    // A failed checks read leaves the merge state as read: Merge then says it couldn't read the checks.
    if (pr === 'open' || pr === 'draft') checks = await readChecks(exec, w.worktree, prUrl).catch(() => null);
  } else {
    const id = azurePrId(prUrl);
    if (id === null) throw new Error(`can't find the PR's id in ${prUrl}`);
    const out = await az(exec, w.worktree, ['repos', 'pr', 'show', '--id', id, '--output', 'json']);
    state = azureMergeState(JSON.parse(out || '{}') as { mergeStatus?: string });
  }
  if (state !== 'conflicts') return { state, files: [], pr, checks, locallyClean: false };
  const files = await conflictFiles(exec, w, remote);
  return { state, files: files ?? [], pr, checks, locallyClean: files !== null && files.length === 0 };
}

/**
 * Whether a TFS job's branch has merged, read with git alone: fetch the trunk from the PR remote, then is the branch's
 * commit (the worktree's HEAD) in it? If so, the merge commit is the first commit on the trunk's first-parent line
 * that holds it: the merge commit of a `--no-ff` merge, or the branch commit itself after a fast-forward. A squash
 * merge leaves the branch commit out of the trunk, so it never reads as merged (It is merged is Nick's way then).
 * Throws when the fetch or a read fails.
 */
export async function tfsMergeOf(exec: Exec, w: Workspace, remote = 'origin'): Promise<{ merged: boolean; sha: string | null }> {
  await fetchTrunk(exec, w.worktree, w.baseBranch, remote);
  const trunk = trunkRef(w.baseBranch, remote);
  const tip = await run(exec, 'git', ['rev-parse', 'HEAD'], w.worktree);
  const r = await exec('git', ['merge-base', '--is-ancestor', tip, trunk], { cwd: w.worktree });
  if (r.code === 1) return { merged: false, sha: null };
  if (r.code !== 0) throw new Error(`couldn't tell whether ${w.branch} is in ${w.baseBranch}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  // Newest first: the trunk's first-parent commits that descend from the branch commit.
  const line = (await run(exec, 'git', ['rev-list', '--first-parent', '--ancestry-path', `${tip}..${trunk}`], w.worktree))
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const oldest = line[line.length - 1];
  if (oldest === undefined) return { merged: true, sha: tip };
  // Its first parent is the branch commit: the branch commit is on the first-parent line itself (a fast-forward).
  const firstParent = await run(exec, 'git', ['rev-parse', `${oldest}^1`], w.worktree).catch(() => '');
  const sha = firstParent === tip ? tip : oldest;
  if (!isSha(sha)) throw new Error(`git gave no merge commit for ${w.branch}`);
  return { merged: true, sha };
}

/**
 * Merges the PR on GitHub with a merge commit, as this repo's PRs are: `gh pr merge --merge -- <url>`. Nothing else:
 * no `--delete-branch` (GitHub's own setting for the repo decides), no `--admin`, no `--auto`. Throws gh's reason.
 * App code, run only for Nick's Merge or his Merge when checks pass; a step is denied `gh pr merge` (permissions.ts).
 */
export async function mergePr(exec: Exec, cwd: string | undefined, prUrl: string): Promise<void> {
  if (hostOf(prUrl) !== 'github') throw new Error(`only GitHub PRs merge from ARIADNE, not ${prUrl}`);
  const r = await exec('gh', ['pr', 'merge', '--merge', '--', prUrl], cwd === undefined ? {} : { cwd });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 500) || `gh pr merge exited ${r.code}`);
}

interface AzPr {
  pullRequestId: number;
  repository: { webUrl: string };
}

function azPrUrl(pr: AzPr): string {
  return `${pr.repository.webUrl}/pullrequest/${pr.pullRequestId}`;
}

/** az is a .cmd on Windows, so it runs through cmd. Nothing cmd treats specially may reach its arguments. */
export function az(exec: Exec, cwd: string, args: string[]): Promise<string> {
  return process.platform === 'win32' ? run(exec, 'cmd.exe', ['/d', '/c', 'az', ...args], cwd) : run(exec, 'az', args, cwd);
}
