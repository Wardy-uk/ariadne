// ARIADNE's own updates, pure: where they come from (the update source), which GitHub release is newer than the
// running copy, the release's manifest (its installer's name and sha512), what to do with a staged update at startup,
// and the words the banner and About show. The I/O (gh, files, the hash) is src/runner/appupdate.ts's.
//
// Updates are GitHub releases on the source repo, read and downloaded with the engineer's own gh login: the app never
// holds a token, never reads one from gh, and never puts one in an environment.

/**
 * The update source when <data>/update.json names none: OWNER/REPO, or HOST/OWNER/REPO for a GitHub Enterprise host.
 * Moving every copy to a new repo is one release whose default names it (and update.json overrides it per laptop).
 */
export const DEFAULT_UPDATE_SOURCE = 'Wardy-uk/ariadne';

/** The installer a release carries, as electron-builder's nsis.artifactName names it. */
export const installerName = (version: string): string => `ARIADNE-Setup-${version}.exe`;

/** The manifest a release carries beside its installer: `{ version, file, sha512 }` (sha512 in hex), written by CI. */
export const MANIFEST_NAME = 'ARIADNE-release.json';

/** How often an installed copy looks for a newer release, after the check at startup. */
export const CHECK_EVERY_MS = 60 * 60 * 1000;

export interface UpdateSource {
  /** As written: what gh's --repo is given, unchanged. */
  text: string;
  /** The GitHub host: github.com unless the source names one. */
  host: string;
  owner: string;
  repo: string;
}

const PLAIN_NAME = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;
const PLAIN_HOST = /^[A-Za-z0-9][A-Za-z0-9.-]*(:\d{1,5})?$/;

/**
 * An update source: `OWNER/REPO` or `HOST/OWNER/REPO` (gh's own --repo form), plain names only, so nothing in it can
 * be taken as a flag or a path. Returns the source, or why it isn't one.
 */
export function parseSource(text: unknown): UpdateSource | { why: string } {
  if (typeof text !== 'string' || text.trim() === '') return { why: 'the update source is empty: give it as OWNER/REPO or HOST/OWNER/REPO' };
  const t = text.trim();
  const parts = t.split('/');
  const bad = { why: `"${t}" isn't an update source: give it as OWNER/REPO or HOST/OWNER/REPO` };
  if (parts.length === 2) {
    const [owner, repo] = parts as [string, string];
    if (!PLAIN_NAME.test(owner) || !PLAIN_NAME.test(repo)) return bad;
    return { text: t, host: 'github.com', owner, repo };
  }
  if (parts.length === 3) {
    const [host, owner, repo] = parts as [string, string, string];
    if (!PLAIN_HOST.test(host) || !PLAIN_NAME.test(owner) || !PLAIN_NAME.test(repo)) return bad;
    return { text: t, host: host.toLowerCase(), owner, repo };
  }
  return bad;
}

export const isSource = (s: UpdateSource | { why: string }): s is UpdateSource => !('why' in s);

/** A version's numbers and whether it is a prerelease (`1.2.3-beta.1`); a leading `v` is allowed. Null if it isn't one. */
export function parseVersion(text: string): { parts: [number, number, number]; prerelease: boolean } | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(text.trim());
  if (!m) return null;
  return { parts: [Number(m[1]), Number(m[2]), Number(m[3])], prerelease: m[4] !== undefined };
}

/** Whether version `a` is newer than `b` (numbers only; a prerelease counts below its release). False if either isn't one. */
export function newerThan(a: string, b: string): boolean {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) {
    const d = (x.parts[i] as number) - (y.parts[i] as number);
    if (d !== 0) return d > 0;
  }
  return !x.prerelease && y.prerelease;
}

/** The version a tag names: `v0.2.0` is 0.2.0. */
export const versionOfTag = (tag: string): string => tag.trim().replace(/^v/, '');

/** What `gh release view --json tagName,isDraft,isPrerelease,assets` gives (only the fields read). */
export interface GhRelease {
  tagName?: unknown;
  isDraft?: unknown;
  isPrerelease?: unknown;
  assets?: unknown;
}

/** A newer release to download: its tag and version, and the two assets fetched. */
export interface NewRelease {
  tag: string;
  version: string;
  installer: string;
  manifest: string;
}

/**
 * The release gh found, if it is one to download: not a draft, not a prerelease, a version newer than the running
 * one, carrying the installer and the manifest. Else why not, in words (`newest` is set when it is simply not newer;
 * `missing` when it is newer but lacks an asset, which the updater reports as a failure).
 */
export function pickRelease(release: GhRelease, current: string): NewRelease | { none: string; newest?: string; missing?: true } {
  const tag = typeof release.tagName === 'string' ? release.tagName : '';
  const version = versionOfTag(tag);
  if (!tag || !parseVersion(version)) return { none: `the newest release's tag "${tag}" isn't a version` };
  if (release.isDraft === true) return { none: `${tag} is a draft` };
  if (release.isPrerelease === true || parseVersion(version)?.prerelease) return { none: `${tag} is a prerelease` };
  if (!newerThan(version, current)) return { none: `${version} is the newest`, newest: version };
  const names = Array.isArray(release.assets)
    ? release.assets.flatMap((a) => (typeof a === 'object' && a !== null && typeof (a as { name?: unknown }).name === 'string' ? [(a as { name: string }).name] : []))
    : [];
  const installer = installerName(version);
  for (const needed of [installer, MANIFEST_NAME]) {
    // A newer release you can't install is a failure to say, never "up to date" (`missing`).
    if (!names.includes(needed)) return { none: `${tag} has no ${needed}`, missing: true };
  }
  return { tag, version, installer, manifest: MANIFEST_NAME };
}

export interface Manifest {
  version: string;
  file: string;
  /** The installer's SHA-512, in lower-case hex. */
  sha512: string;
}

/** The release's manifest, if it is one: a version, a plain file name and a 128-digit hex SHA-512. Null otherwise. */
export function parseManifest(text: string): Manifest | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null) return null;
  const { version, file, sha512 } = v as Record<string, unknown>;
  if (typeof version !== 'string' || !parseVersion(version)) return null;
  if (typeof file !== 'string' || !/^[\w.-]+$/.test(file)) return null;
  if (typeof sha512 !== 'string' || !/^[0-9a-fA-F]{128}$/.test(sha512)) return null;
  return { version, file, sha512: sha512.toLowerCase() };
}

/** An update downloaded and checked, waiting for a restart: <data>/updates/staged.json. */
export interface StagedUpdate {
  version: string;
  /** The installer's full path. */
  file: string;
  sha512: string;
  /** The source it came from. */
  source: string;
  at: string;
}

/** An install started: <data>/updates/attempt.json, written just before the app quits for the installer. */
export interface InstallAttempt {
  version: string;
  at: string;
  /** The install's log (<data>/logs/update.log). */
  log: string;
}

/** What startup does about updates, before any step starts or resumes. */
export type AtStart =
  | { act: 'install'; staged: StagedUpdate }
  /** An install of this version was tried and the app is still older: say so, and don't try again by itself. */
  | { act: 'failed'; attempt: InstallAttempt }
  /** A staged update or attempt for this version or older: the install worked, or it is stale. Tidy it away. */
  | { act: 'clean' }
  | { act: 'none' };

/**
 * At startup: a staged update newer than the running copy is installed (the app quits for the installer), unless an
 * install of that version was already tried and the app came back on the old one, which is said, not retried. A
 * staged version newer than the failed attempt (a fixed release, found after the failure) installs as usual.
 */
export function installAtStart(staged: StagedUpdate | null, attempt: InstallAttempt | null, current: string): AtStart {
  const newerStaged = staged !== null && newerThan(staged.version, current);
  if (attempt && newerThan(attempt.version, current) && !(newerStaged && newerThan(staged.version, attempt.version))) {
    return { act: 'failed', attempt };
  }
  if (newerStaged) return { act: 'install', staged };
  if (staged || attempt) return { act: 'clean' };
  return { act: 'none' };
}

/** The updater's state, memory only. */
export type UpdateState =
  /** Not an installed copy (a checkout): no checks; npm run update and restart-self as before. */
  | { kind: 'off' }
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'current'; newest: string | null; why: string }
  | { kind: 'downloading'; version: string }
  | { kind: 'ready'; version: string }
  /** Restart to install pressed: the queue is held, waiting for the running steps to end. */
  | { kind: 'waiting'; version: string; running: number }
  | { kind: 'installing'; version: string }
  | { kind: 'failed'; why: string }
  | { kind: 'install-failed'; version: string; log: string };

/** The running version as the top bar shows it, beside About: `v0.1.3`, or null when it isn't known. */
export function versionLabel(current: string | undefined): string | null {
  return current ? `v${current}` : null;
}

/** What the window shows: the state, the source, the last check, and the running version. */
export interface UpdateView {
  state: UpdateState;
  /** The source as read now (update.json, else the default). */
  source: string;
  /** Why update.json's source isn't one, or null. */
  sourceError: string | null;
  checkedAt: string | null;
  current: string;
}

/** One line for the banner and About; null when there is nothing to say on the banner (only `ready` and after). */
export function updateLine(state: UpdateState): string {
  switch (state.kind) {
    case 'off':
      return 'Updates: this copy runs from a checkout, so it updates with npm run update.';
    case 'idle':
      return 'Updates: not checked yet.';
    case 'checking':
      return 'Looking for a newer ARIADNE…';
    case 'current':
      return state.newest ? `ARIADNE is up to date (${state.newest} is the newest release).` : `ARIADNE is up to date: ${state.why}.`;
    case 'downloading':
      return `Downloading ARIADNE ${state.version}…`;
    case 'ready':
      return `ARIADNE ${state.version} is ready`;
    case 'waiting':
      return `ARIADNE ${state.version}: waiting for ${state.running} running step${state.running === 1 ? '' : 's'} to finish`;
    case 'installing':
      return `Installing ARIADNE ${state.version}…`;
    case 'failed':
      return `Couldn't check for updates: ${state.why}`;
    case 'install-failed':
      return `The update to ${state.version} didn't install`;
  }
}

/** Whether the banner shows the update: once one is ready, and until it installs or fails to. */
export const bannerShowsUpdate = (state: UpdateState): boolean => ['ready', 'waiting', 'installing', 'install-failed'].includes(state.kind);

/** Restart to install is offered while an update is ready, and as Try again after a failed install. */
export const canRestartToInstall = (state: UpdateState): boolean => state.kind === 'ready' || state.kind === 'install-failed';

/**
 * gh's failure, as one line naming what to do. `spawnError` is set when gh couldn't be started at all; otherwise its
 * exit code and stderr. Never includes more of gh's output than its first line.
 */
export function ghWhy(source: UpdateSource, failure: { spawnError?: string; code?: number; stderr?: string }): string {
  if (failure.spawnError !== undefined) return "gh isn't installed: install it on the Setup screen";
  const err = failure.stderr ?? '';
  if (/not logged in|gh auth login|authentication required|no oauth|HTTP 401|bad credentials/i.test(err)) {
    return `gh isn't signed in to ${source.host}: sign in on the Setup screen${source.host === 'github.com' ? '' : ` (gh auth login --hostname ${source.host})`}`;
  }
  if (/release not found/i.test(err)) return `${source.text} has no release yet`;
  if (/could not resolve to a repository|not found|HTTP 404|HTTP 403/i.test(err)) return `gh can't see ${source.text}: ask for read access to it`;
  const first = err.split(/\r?\n/).find((l) => l.trim() !== '')?.trim() ?? `exit code ${failure.code ?? 'unknown'}`;
  return `gh couldn't read ${source.text}'s releases: ${first.slice(0, 200)}`;
}
