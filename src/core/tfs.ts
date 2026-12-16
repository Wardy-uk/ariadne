// On-premises TFS (Azure DevOps Server), pure. Neither az nor gh reaches it, so after pushing the branch with git's own
// login the app makes the PR through TFS's Git REST API with the credential git holds for the remote (pr.ts). When it
// can't, TFS's own create-PR page, with the branches filled in, is the fallback. Everything here works from a remote's
// URL (or a server's reply) alone.

import { isGitHubPr } from './job.js';

/** Where a remote's PRs go, by its URL: GitHub, cloud Azure DevOps, on-premises TFS, or null for none of them. */
export type PrHost = 'github' | 'azure-devops' | 'tfs';

const CLOUD_AZURE = /(^|\.)dev\.azure\.com$|\.visualstudio\.com$/i;

function parsed(url: string): URL | null {
  try {
    return new URL(url.trim());
  } catch {
    return null;
  }
}

/**
 * An on-premises TFS remote (or a page on one): an http(s) or ssh URL with `/_git/` in its path, on a host that isn't
 * github.com, dev.azure.com or *.visualstudio.com.
 */
export function isOnPremTfs(url: string): boolean {
  const u = parsed(url);
  if (u === null || !['http:', 'https:', 'ssh:'].includes(u.protocol)) return false;
  const host = u.hostname.toLowerCase();
  if (host === '' || host === 'github.com' || host.endsWith('.github.com') || CLOUD_AZURE.test(host)) return false;
  return /\/_git\/[^/]/.test(u.pathname);
}

export function prHostOf(url: string): PrHost | null {
  if (isGitHubPr(url)) return 'github';
  if (/dev\.azure\.com|\.visualstudio\.com/i.test(url)) return 'azure-devops';
  if (isOnPremTfs(url)) return 'tfs';
  return null;
}

/**
 * The TFS repo's web address from its remote URL: no user part, no trailing `.git` or `/`, no query. An ssh remote's
 * page is on https at the same path, without the ssh port (TFS's web path matches its ssh path).
 */
export function tfsWebUrl(remoteUrl: string): string {
  const u = parsed(remoteUrl);
  if (u === null || !isOnPremTfs(remoteUrl)) throw new Error(`${remoteUrl} isn't an on-premises TFS repo`);
  const origin = u.protocol === 'ssh:' ? `https://${u.hostname}` : `${u.protocol}//${u.host}`;
  const path = u.pathname.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  return `${origin}${path}`;
}

/** TFS's create-PR page for the branch into the trunk, both filled in. */
export function tfsCreatePrUrl(remoteUrl: string, branch: string, trunk: string): string {
  return `${tfsWebUrl(remoteUrl)}/pullrequestcreate?sourceRef=${encodeURIComponent(branch)}&targetRef=${encodeURIComponent(trunk)}`;
}

/** Whether a link is TFS's create-PR page (the fallback, no PR made yet), not a PR's own page. */
export function isTfsCreatePrLink(url: string | null): boolean {
  return url !== null && isOnPremTfs(url) && /\/pullrequestcreate(?:[?#]|$)/i.test(url);
}

/**
 * A git remote's name as repos.json may give it (`prRemote`): letters, digits, `.`, `_` and `-`, starting with neither
 * a dot nor a dash, so git never reads it as an option or a path.
 */
export function isPlainRemoteName(name: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(name) && !name.startsWith('.') && !name.startsWith('-');
}

/**
 * Whether the window opens a PR link in the browser: any https link, as before; a plain-http one only when it is a
 * job's own PR link on a TFS server (some on-premises TFS serve only http), so the window can't be made to open any
 * other http page.
 */
export function opensInBrowser(url: string, jobPrUrls: readonly string[]): boolean {
  if (/^https:\/\//.test(url)) return true;
  return /^http:\/\//.test(url) && isOnPremTfs(url) && jobPrUrls.includes(url);
}

/** The part of a TFS repo's web address before `/_git/<repo>`: the project (or collection) the Git REST API hangs from. */
export function tfsApiBase(remoteUrl: string): string {
  const web = tfsWebUrl(remoteUrl);
  return web.slice(0, web.indexOf('/_git/'));
}

/** The repo's name, the path segment after `/_git/`. */
export function tfsRepoName(remoteUrl: string): string {
  const web = tfsWebUrl(remoteUrl);
  return decodeURIComponent(web.slice(web.indexOf('/_git/') + '/_git/'.length).split('/')[0] ?? '');
}

/** Git REST API: where a repo's pull requests are listed and created. */
export function tfsPrApiUrl(remoteUrl: string): string {
  const web = tfsWebUrl(remoteUrl);
  const at = web.indexOf('/_git/');
  const repo = web.slice(at + '/_git/'.length).split('/')[0] ?? '';
  return `${web.slice(0, at)}/_apis/git/repositories/${repo}/pullrequests`;
}

/** A made PR's own page: the repo's web address and `/pullrequest/<id>` (it keeps `/_git/`, so the host is still read as TFS). */
export function tfsPrLink(remoteUrl: string, id: number): string {
  return `${tfsWebUrl(remoteUrl)}/pullrequest/${id}`;
}

/** The longest PR description TFS takes (Azure DevOps's documented limit). */
export const TFS_DESCRIPTION_MAX = 4000;
const CUT_LINE = `\n\n_Cut to 4,000 characters: the full description is in ARIADNE._`;

/** The description as TFS takes it: unchanged when it fits, else cut so that it ends in a line saying so and is within the limit. */
export function cutDescription(body: string): { text: string; cut: boolean } {
  if (body.length <= TFS_DESCRIPTION_MAX) return { text: body, cut: false };
  return { text: body.slice(0, TFS_DESCRIPTION_MAX - CUT_LINE.length).trimEnd() + CUT_LINE, cut: true };
}

/**
 * The api-version to send, from the server's own list of its git resources (its reply to OPTIONS on `_apis/git`,
 * `{ value: [{ resourceName, releasedVersion, maxVersion }] }`): the `pullRequests` entry's released version, else its
 * max version as a preview (`6.0-preview`). Null when the reply names neither, so nothing is guessed.
 */
export function chooseApiVersion(json: string): string | null {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(json);
  } catch {
    return null;
  }
  const value = (parsedJson as { value?: unknown } | null)?.value;
  if (!Array.isArray(value)) return null;
  const entry = value.find((e: unknown) => String((e as { resourceName?: unknown } | null)?.resourceName ?? '').toLowerCase() === 'pullrequests') as
    | { releasedVersion?: unknown; maxVersion?: unknown }
    | undefined;
  if (entry === undefined) return null;
  const version = (v: unknown): string | null => (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) ? v.trim() : null);
  const released = version(entry.releasedVersion);
  if (released !== null && !/^0(\.0+)?$/.test(released)) return released;
  const max = version(entry.maxVersion);
  return max !== null && !/^0(\.0+)?$/.test(max) ? `${max}-preview` : null;
}

/** A reason as one line of at most 200 characters, with every secret in it (the token, a header made from it) hidden. */
export function maskSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s !== '') out = out.split(s).join('[hidden]');
  out = out.replace(/\s+/g, ' ').trim();
  return out.length > 200 ? `${out.slice(0, 199)}…` : out;
}
