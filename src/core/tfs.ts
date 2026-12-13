// On-premises TFS (Azure DevOps Server), pure. Neither az nor the REST API can reach it with Windows login, and the app
// holds no tokens, so a TFS repo's PR is made on TFS's own create-PR page: the app pushes the branch with git's own
// login and opens that page with the branches filled in. Everything here works from a remote's URL alone.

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
