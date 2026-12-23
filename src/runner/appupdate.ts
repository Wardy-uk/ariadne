// ARIADNE's own updates, in an installed copy only (a checkout keeps npm run update and restart-self).
//
// The source is a setting: <data>/update.json `{ "source": "OWNER/REPO" }` (or HOST/OWNER/REPO), read fresh on every
// check, else DEFAULT_UPDATE_SOURCE. The check and the download go through the engineer's own gh login and nothing
// else: `gh release view --repo <source>` finds the newest release, `gh release download` fetches its installer and
// manifest into <data>/updates/<version>/, and the installer is staged (<data>/updates/staged.json) only once its
// SHA-512 matches the manifest's. This module never reads a token from gh and never sets one in any environment: gh
// keeps its own login.
//
// Installing is the next start's (installAtStart, before the runner starts) or Restart to install's (main.ts, once the
// runner's restartWhenIdle says no step runs): the app records the attempt, starts the install helper (INSTALL_SCRIPT,
// a hidden PowerShell, outside the install folder the installer replaces) and quits. The helper waits for the app's
// process to end, runs the installer silently as an update, and starts the old app again if the installer fails.

import { createHash } from 'node:crypto';
import { type Dirent, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AtStart,
  CHECK_EVERY_MS,
  DEFAULT_UPDATE_SOURCE,
  type InstallAttempt,
  type StagedUpdate,
  type UpdateSource,
  type UpdateState,
  type UpdateView,
  ghWhy,
  installAtStart,
  isSource,
  parseManifest,
  parseSource,
  pickRelease,
} from '../core/appupdate.js';
import type { Exec } from './exec.js';

/** The setting's file, in the data folder. */
export const updateSettingsFile = (dataDir: string): string => join(dataDir, 'update.json');
/** Where downloads, the staged update and the install attempt live. */
export const updatesDir = (dataDir: string): string => join(dataDir, 'updates');
const stagedFile = (dataDir: string): string => join(updatesDir(dataDir), 'staged.json');
const attemptFile = (dataDir: string): string => join(updatesDir(dataDir), 'attempt.json');
/** The install helper's log. */
export const updateLogFile = (dataDir: string): string => join(dataDir, 'logs', 'update.log');

/** The source as read now: update.json's, else the default. A source that isn't one is said, and nothing is checked. */
export function readUpdateSource(dataDir: string, fallback = DEFAULT_UPDATE_SOURCE): { source: UpdateSource | null; text: string; error: string | null } {
  const file = updateSettingsFile(dataDir);
  let text = fallback;
  if (existsSync(file)) {
    try {
      const v = JSON.parse(readFileSync(file, 'utf8')) as { source?: unknown };
      if (v.source !== undefined) text = typeof v.source === 'string' ? v.source : '';
    } catch (err) {
      return { source: null, text: '', error: `update.json doesn't read as JSON: ${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const parsed = parseSource(text);
  return isSource(parsed) ? { source: parsed, text: parsed.text, error: null } : { source: null, text, error: parsed.why };
}

/** Writes the source to update.json (other fields kept). Returns why not, or null. */
export function writeUpdateSource(dataDir: string, text: string): string | null {
  const parsed = parseSource(text);
  if (!isSource(parsed)) return parsed.why;
  const file = updateSettingsFile(dataDir);
  let rest: Record<string, unknown> = {};
  try {
    if (existsSync(file)) rest = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    rest = {};
  }
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file, `${JSON.stringify({ ...rest, source: parsed.text }, null, 2)}\n`);
  return null;
}

/**
 * Empties a folder of the updater's own (a download, or updates/ itself) without a recursive delete: each plain file
 * goes, each folder of plain files is emptied the same way and then removed if empty, and a link is never followed or
 * removed. A folder left with anything else in it stays.
 */
function removeOwnFiles(dir: string): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isFile()) rmSync(path, { force: true });
    else if (e.isDirectory() && !e.isSymbolicLink()) removeOwnFiles(path);
  }
  try {
    rmdirSync(dir);
  } catch {
    // Not empty (something that isn't the updater's), or already gone: left as it is.
  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** The installer's SHA-512 in lower-case hex, read as a stream (installers are large). */
export function sha512Of(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha512');
    createReadStream(file)
      .on('error', reject)
      .on('data', (d) => hash.update(d))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

export interface AppUpdaterOptions {
  /** The app's exec: gh is the only program the updater runs. */
  exec: Exec;
  dataDir: string;
  /** The running copy's version (app.getVersion()). */
  version: string;
  /** The source when update.json names none. Default: DEFAULT_UPDATE_SOURCE. */
  defaultSource?: string;
  /** The environment gh runs in (the app's own; nothing is added to it). */
  env?: NodeJS.ProcessEnv;
  now?: () => string;
  onChange?: () => void;
  /** How often to check after the first. Default: hourly. */
  everyMs?: number;
  /** Empties the updater's own folder. Default: removeOwnFiles. Tests give one that fails. */
  removeFiles?: (dir: string) => void;
}

export class AppUpdater {
  private state: UpdateState = { kind: 'idle' };
  private checkedAt: string | null = null;
  private going: Promise<UpdateState> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly now: () => string;

  constructor(private readonly opts: AppUpdaterOptions) {
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  /** The source as read now. */
  source(): { source: UpdateSource | null; text: string; error: string | null } {
    return readUpdateSource(this.opts.dataDir, this.opts.defaultSource);
  }

  /** Sets the source (ctl upgrade source). The next check uses it; no restart. Returns why not, or null. */
  setSource(text: string): string | null {
    const why = writeUpdateSource(this.opts.dataDir, text);
    if (why === null) this.opts.onChange?.();
    return why;
  }

  view(): UpdateView {
    const s = this.source();
    return { state: this.state, source: s.text, sourceError: s.error, checkedAt: this.checkedAt, current: this.opts.version };
  }

  /** The update staged for the next restart, if any (only one the manifest's hash matched is ever written). */
  staged(): StagedUpdate | null {
    return readJson<StagedUpdate>(stagedFile(this.opts.dataDir));
  }

  attempt(): InstallAttempt | null {
    return readJson<InstallAttempt>(attemptFile(this.opts.dataDir));
  }

  /**
   * Startup's decision (before the runner starts). Tidies a stale staged update or a finished attempt away; a failed
   * attempt is shown as install-failed and isn't tried again until Try again.
   */
  atStart(): AtStart {
    const decided = installAtStart(this.staged(), this.attempt(), this.opts.version);
    if (decided.act === 'clean') this.clear();
    if (decided.act === 'failed') this.set({ kind: 'install-failed', version: decided.attempt.version, log: decided.attempt.log });
    if (decided.act === 'install') this.set({ kind: 'installing', version: decided.staged.version });
    return decided;
  }

  /** Records that the install of `staged` is starting, so a start on the old version knows it didn't install. */
  recordAttempt(staged: StagedUpdate): void {
    mkdirSync(updatesDir(this.opts.dataDir), { recursive: true });
    const attempt: InstallAttempt = { version: staged.version, at: this.now(), log: updateLogFile(this.opts.dataDir) };
    writeFileSync(attemptFile(this.opts.dataDir), JSON.stringify(attempt, null, 2));
    this.set({ kind: 'installing', version: staged.version });
  }

  /** Try again after a failed install: forgets the attempt, so the staged update may install. */
  forgetAttempt(): void {
    rmSync(attemptFile(this.opts.dataDir), { force: true });
    const staged = this.staged();
    this.set(staged ? { kind: 'ready', version: staged.version } : { kind: 'idle' });
  }

  /** Restart to install is waiting for running steps (main.ts, from the runner's restartWhenIdle). */
  waiting(version: string, running: number): void {
    this.set({ kind: 'waiting', version, running });
  }

  /** Restart to install gave up (the app is stopping, or the hold failed): back to ready. */
  ready(version: string): void {
    this.set({ kind: 'ready', version });
  }

  /** Checks now, then every day. */
  start(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), this.opts.everyMs ?? CHECK_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One check at a time: a second call while one runs gets the same result. */
  check(): Promise<UpdateState> {
    this.going ??= this.checkOnce().finally(() => {
      this.going = null;
    });
    return this.going;
  }

  private async checkOnce(): Promise<UpdateState> {
    // Nothing to fetch while an install is on its way.
    if (this.state.kind === 'waiting' || this.state.kind === 'installing') return this.state;
    // After a failed install the checks go on, so a release that fixes the broken one still arrives: only a version
    // newer than the failed one is fetched (and installs at the next start). Anything else, a gh failure included,
    // leaves the failure on show until Try again; the failed version is never fetched or installed again by itself.
    if (this.state.kind === 'install-failed') {
      const failed = this.state;
      const found = await this.fetchNewer(failed.version);
      return found.kind === 'ready' ? found : this.set(failed);
    }
    return this.fetchNewer(this.opts.version);
  }

  /** One check: the newest release, downloaded and checked when it is newer than `than`. */
  private async fetchNewer(than: string): Promise<UpdateState> {
    const { source, error } = this.source();
    if (!source) return this.set({ kind: 'failed', why: error ?? 'no update source' });
    this.set({ kind: 'checking' });
    this.checkedAt = this.now();
    const viewed = await this.gh(source, ['release', 'view', '--repo', source.text, '--json', 'tagName,isDraft,isPrerelease,assets']);
    if ('why' in viewed) return this.set({ kind: 'failed', why: viewed.why });
    let release: unknown;
    try {
      release = JSON.parse(viewed.stdout);
    } catch {
      return this.set({ kind: 'failed', why: `gh's answer about ${source.text} wasn't JSON` });
    }
    const picked = pickRelease(typeof release === 'object' && release !== null ? release : {}, than);
    if ('none' in picked) {
      // A newer release with no installer (or one for another version) can't be installed: that is a failure to show.
      if (picked.missing) return this.set({ kind: 'failed', why: picked.none });
      return this.set({ kind: 'current', newest: picked.newest ?? null, why: picked.none });
    }

    // Already downloaded and checked (an earlier check, or this one after a restart): nothing to fetch again.
    const staged = this.staged();
    if (staged && staged.version === picked.version && staged.source === source.text && existsSync(staged.file)) {
      return this.set({ kind: 'ready', version: staged.version });
    }
    this.set({ kind: 'downloading', version: picked.version });
    const dir = join(updatesDir(this.opts.dataDir), picked.version);
    removeOwnFiles(dir);
    mkdirSync(dir, { recursive: true });
    const downloaded = await this.gh(source, [
      'release',
      'download',
      picked.tag,
      '--repo',
      source.text,
      '--pattern',
      picked.installer,
      '--pattern',
      picked.manifest,
      '--dir',
      dir,
      '--clobber',
    ]);
    if ('why' in downloaded) return this.set({ kind: 'failed', why: downloaded.why });

    const installer = join(dir, picked.installer);
    const manifestFile = join(dir, picked.manifest);
    const manifest = existsSync(manifestFile) ? parseManifest(readFileSync(manifestFile, 'utf8')) : null;
    if (!manifest) return this.reject(dir, `${picked.tag}'s ${picked.manifest} is missing or not a manifest, so its installer can't be checked`);
    if (manifest.version !== picked.version || manifest.file !== picked.installer) {
      return this.reject(dir, `${picked.tag}'s manifest is for ${manifest.file} ${manifest.version}, not ${picked.installer}`);
    }
    if (!existsSync(installer)) return this.reject(dir, `gh didn't download ${picked.installer}`);
    const hash = await sha512Of(installer);
    if (hash !== manifest.sha512) return this.reject(dir, `the download of ${picked.installer} doesn't match its checksum, so it wasn't kept`);

    const stage: StagedUpdate = { version: picked.version, file: installer, sha512: hash, source: source.text, at: this.now() };
    // Written whole and then renamed: a half-written staged.json is never read as an update.
    const tmp = `${stagedFile(this.opts.dataDir)}.tmp`;
    writeFileSync(tmp, JSON.stringify(stage, null, 2));
    renameSync(tmp, stagedFile(this.opts.dataDir));
    return this.set({ kind: 'ready', version: picked.version });
  }

  /** A download that didn't check out: removed, nothing staged, and said in one line. */
  private reject(dir: string, why: string): UpdateState {
    removeOwnFiles(dir);
    return this.set({ kind: 'failed', why });
  }

  /** Runs gh with the app's own environment. Its failure comes back as one line (ghWhy), never thrown. */
  private async gh(source: UpdateSource, args: string[]): Promise<{ stdout: string } | { why: string }> {
    try {
      const r = await this.opts.exec('gh', args, this.opts.env ? { env: this.opts.env } : {});
      if (r.code !== 0) return { why: ghWhy(source, { code: r.code, stderr: r.stderr || r.stdout }) };
      return { stdout: r.stdout };
    } catch (err) {
      return { why: ghWhy(source, { spawnError: err instanceof Error ? err.message : String(err) }) };
    }
  }

  /**
   * Removes the staged update, the attempt and every download. A file that won't go (EPERM while a scanner still holds
   * the installer just after an install: 23 Dec 2026, "ARIADNE couldn't start") is left for the next start: a leftover
   * must never stop ARIADNE starting.
   */
  private clear(): void {
    try {
      (this.opts.removeFiles ?? removeOwnFiles)(updatesDir(this.opts.dataDir));
    } catch {
      // Tidied at the next start: the same stale update decides 'clean' again.
    }
  }

  private set(state: UpdateState): UpdateState {
    this.state = state;
    this.opts.onChange?.();
    return state;
  }
}

/** What Restart to install needs of the runner: its hold (A2's rule, as restart-self's), which the Runner fits. */
export interface InstallHold {
  /** Holds the queue and resolves once no step runs, calling `waiting` with how many still do. */
  restartWhenIdle(holder: string, waiting: (running: number) => void): Promise<void>;
  releaseHold(holder: string): void;
}

export interface RestartToInstallDeps {
  /** Null in a checkout, which never installs. */
  updater: AppUpdater | null;
  hold: InstallHold;
  /** Starts the install helper for the staged update: why not, or null once it has started. */
  startInstaller(staged: StagedUpdate): Promise<string | null>;
  quit(): void;
  isQuitting(): boolean;
  /** Says why the install couldn't start (a desktop notification). */
  notify(why: string): void;
  /** Whether Restart to install has begun, so a second press while it waits does nothing. */
  state: { restarting: boolean };
}

/**
 * Restart to install, and Try again after a failed install (A2's rules, as restart-self): the queue is held, so no
 * queued job starts; while any step runs it waits, saying how many; once none runs, the installer starts and the app
 * quits. Never mid-step. Returns why not, or null once it has begun.
 */
export function restartToInstall(d: RestartToInstallDeps): string | null {
  const { updater, hold, state } = d;
  if (!updater) return 'ARIADNE updates itself only as an installed copy.';
  if (state.restarting) return null;
  if (updater.view().state.kind === 'install-failed') updater.forgetAttempt();
  const staged = updater.staged();
  if (!staged) return 'No update is ready: Check now looks for one.';
  state.restarting = true;
  const giveUp = (why: string): void => {
    // Quit meanwhile (the tray's Quit): nothing installs now; the staged update installs at the next start.
    if (d.isQuitting()) return;
    state.restarting = false;
    hold.releaseHold('update');
    updater.ready(staged.version);
    d.notify(why);
  };
  void hold
    .restartWhenIdle('update', (running) => updater.waiting(staged.version, running))
    .then(() => d.startInstaller(staged))
    .then((why) => (why === null ? d.quit() : giveUp(why)))
    .catch((err: unknown) => giveUp(err instanceof Error ? err.message : String(err)));
  return null;
}

/**
 * The install helper, run by a hidden PowerShell (Windows' own: nothing under the install folder, which the installer
 * replaces and whose processes it ends). Everything it is given comes in environment variables, never in the script's
 * text: ARIADNE_OLD_PID (the app that is quitting), ARIADNE_INSTALLER, ARIADNE_UPDATE_LOG, ARIADNE_APP_EXE (started
 * again if the install fails, so the engineer isn't left with no ARIADNE). The installer runs silently as an update
 * (`--updated`: the old uninstaller keeps the data and the start-at-login setting) and starts the new app when done.
 */
export const INSTALL_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '$log = $env:ARIADNE_UPDATE_LOG',
  'function Say($t) { Add-Content -LiteralPath $log -Value ((Get-Date).ToString("o") + "  " + $t) }',
  'try {',
  '  $old = Get-Process -Id ([int]$env:ARIADNE_OLD_PID) -ErrorAction SilentlyContinue',
  '  if ($old -and -not $old.WaitForExit(120000)) { Say "ARIADNE (pid $($env:ARIADNE_OLD_PID)) is still running after two minutes: not installing."; exit 1 }',
  '  Start-Sleep -Seconds 1',
  '  Say "installing $($env:ARIADNE_INSTALLER)"',
  '  $p = Start-Process -FilePath $env:ARIADNE_INSTALLER -ArgumentList "/S","--updated","--force-run" -PassThru',
  '  $null = $p.Handle',
  '  $p.WaitForExit()',
  '  Say "the installer ended with exit code $($p.ExitCode)"',
  '  if ($p.ExitCode -ne 0) { Say "starting the old ARIADNE again"; Start-Process -FilePath $env:ARIADNE_APP_EXE }',
  '  exit $p.ExitCode',
  '} catch {',
  '  Say "the update failed: $($_.Exception.Message)"',
  '  if ($env:ARIADNE_APP_EXE) { Start-Process -FilePath $env:ARIADNE_APP_EXE }',
  '  exit 1',
  '}',
].join('\n');

/** The helper's command: PowerShell with the script encoded, so nothing in it is parsed by another shell. */
export function installHelperArgs(): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(INSTALL_SCRIPT, 'utf16le').toString('base64')];
}

/** The helper's environment: the app's own, plus the four values it reads. */
export function installHelperEnv(base: NodeJS.ProcessEnv, t: { pid: number; installer: string; log: string; appExe: string }): NodeJS.ProcessEnv {
  return { ...base, ARIADNE_OLD_PID: String(t.pid), ARIADNE_INSTALLER: t.installer, ARIADNE_UPDATE_LOG: t.log, ARIADNE_APP_EXE: t.appExe };
}
