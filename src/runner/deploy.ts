// Deploys one commit of a repo, end to end, by the recipe in its repos.json entry (`deploy`; the shape and the rules
// are in src/core/deploy.ts). This is app code run in the app's own process, from `ctl deploy` or a merged job's
// deploy (the runner's `Deploy` effect), not a step's command: the step permission rules (permissions.ts) don't apply.
//
// One line per step goes to `say` (ran, skipped and why, or failed and why); it stops at the first failure. Every
// command's full output goes to a log under <data>/deploys/, never cut. The Netlify token is read from the Netlify
// CLI's own login at run time, used only in the Authorization header of an in-process fetch, and replaced in every
// line printed or logged, so it is never shown or stored.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  DEFAULT_WITHIN_SECONDS,
  type DeployCommand,
  type DeployRecipe,
  type DeployStep,
  HOST_LOG_MAX,
  type LiveDiagnosis,
  type Placeholders,
  TRUNK_LOG_MAX,
  checkRecipe,
  diagnoseLive,
  diagnosisLine,
  fill,
  isHostName,
  isHostPath,
  isShaLike,
  matchesWhen,
  parseHostLog,
  parseHostState,
  parseTrunkLog,
  pathMatches,
  realignHostCommand,
  realignLines,
  realignPushArgs,
  redact,
} from '../core/deploy.js';
import { GIT_NO_PROMPT } from '../core/gitlogin.js';
import type { Job } from '../core/job.js';
import type { Exec, ExecResult } from './exec.js';
import { type RepoConfig, fetchTrunk, knownRepos, loadRepoConfig, repoKey, resolveTrunk } from './repos.js';

export const NETLIFY_API = 'https://api.netlify.com/api/v1';

/** Where every deploy's log goes: the only folder the window's Open log opens a file in. */
export function deploysDir(dataDir: string): string {
  return join(dataDir, 'deploys');
}

/** Where the app's own logs go (restart-self's relaunch.log). */
export function logsDir(dataDir: string): string {
  return join(dataDir, 'logs');
}

/**
 * The job's deploy log, for the window's Open log: only the path on its record, and only inside <data>/deploys/, so
 * the window can never open anything else. Returns the path, or why not.
 */
export function deployLogOf(dataDir: string, job: Job): { path: string } | { why: string } {
  const log = job.deploy?.log ?? null;
  if (log === null) return { why: 'this job has no deploy log yet' };
  const path = resolve(log);
  const rel = relative(resolve(deploysDir(dataDir)), path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return { why: `the deploy log isn't in ${deploysDir(dataDir)}` };
  if (!existsSync(path)) return { why: `the deploy log is gone: ${path}` };
  return { path };
}

/** How much of a failed command's output the job keeps; the whole of it is in the log. */
export const OUTPUT_LINES = 40;

/** How long the Netlify deploy may take to be ready. */
const NETLIFY_READY_MS = 10 * 60_000;

export interface DeployTools {
  exec: Exec;
  fetch: typeof fetch;
  dataDir: string;
  /** %APPDATA%: the Netlify CLI keeps its login in netlify/Config/config.json under it. */
  appData: string | undefined;
  /** Netlify's API, for the tests. */
  netlifyApi?: string;
  /** The log file's time. */
  now?: () => Date;
  /** The clock check-url's and Netlify's waits are measured on, in ms. */
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How long between tries of a check-url and looks at a Netlify deploy. */
  everyMs?: number;
}

/** What `ctl deploy` calls: the repo by its name, the sha as typed, and where each line goes. Returns the last lines. */
export type Deploy = (repo: string, sha: string, dryRun: boolean, say: (line: string) => void) => Promise<string>;

/** `ctl deploy`, for the app and the dev host. One deploy of a repo at a time. */
export function deployer(t: DeployTools): Deploy {
  const running = new Set<string>();
  return async (name, sha, dryRun, say) => {
    const repo = knownRepos(t.dataDir).find((r) => r.name.toLowerCase() === name.toLowerCase());
    if (!repo) return `no repo called ${name} in repos.json`;
    const config = loadRepoConfig(t.dataDir, repo.path);
    if (config.deploy === undefined) return `${repo.name} has no deploy recipe in repos.json`;
    if (!isShaLike(sha)) return `usage: deploy <repo> <sha> [--dry-run] (${sha} isn't a commit's sha)`;
    const key = repoKey(repo.path);
    if (running.has(key)) return `a deploy of ${repo.name} is already running: wait for it to end`;
    running.add(key);
    try {
      return (await runDeploy(t, { repoName: repo.name, repoPath: repo.path, config, sha, dryRun, say })).text;
    } finally {
      running.delete(key);
    }
  };
}

export interface DeployRun {
  repoName: string;
  repoPath: string;
  config: RepoConfig;
  sha: string;
  dryRun: boolean;
  say: (line: string) => void;
  /**
   * Each recipe step as it changes (by its place in the recipe): running, then ok, skipped (with why) or failed (with
   * why and a command's last output). A merged job's deploy shows these on the job screen.
   */
  onStep?: (index: number, state: 'running' | 'ok' | 'skipped' | 'failed', detail: string | null) => void;
  /**
   * restart-self: resolves once the app may restart (no step running), telling `waiting` how many steps it waits on
   * meanwhile; throws with why it can't. `not-needed`: ARIADNE already runs the commit (or a later one), so the step is
   * done with no restart. Missing (`ctl deploy`, the dev host): restart-self fails with why. The caller restarts the
   * app once the deploy is recorded.
   */
  restartSelf?: (waiting: (count: number) => void) => Promise<void | 'not-needed'>;
  /** This attempt's log file, as soon as it is made: a job's deploy points Open log at it from the start. */
  onLog?: (path: string) => void;
}

export interface DeployOutcome {
  /** No step failed (a dry run's "would fail" isn't a failure). */
  ok: boolean;
  /** The closing lines, the last naming the log: what `ctl deploy` prints. */
  text: string;
  log: string;
  /** The first failed line, or null. */
  error: string | null;
  /** restart-self ran: the caller restarts the app now. */
  restart: boolean;
  /** restart-self found ARIADNE already runs the commit: nothing to restart. */
  alreadyRunning: boolean;
  /** Why the live commit isn't here, when the deployedSha check failed on that (read-only: see `diagnoseHost`). */
  diagnosis?: LiveDiagnosis;
}

function stampOf(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** A command's output in a line: its last line, where most tools put their summary. */
const lastLine = (s: string): string => s.trim().split(/\r?\n/).filter(Boolean).pop()?.slice(0, 200) ?? '';
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Runs a recipe. Never throws: a failure is in the outcome. */
export async function runDeploy(t: DeployTools, r: DeployRun): Promise<DeployOutcome> {
  const { dataDir } = t;
  const sleep = t.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  const clock = t.clock ?? Date.now;
  const everyMs = t.everyMs ?? 15_000;
  const api = t.netlifyApi ?? NETLIFY_API;
  const given = r.sha.toLowerCase();
  const logDir = join(dataDir, 'deploys');
  mkdirSync(logDir, { recursive: true });
  // One log per attempt: a second one in the same second (a quick Retry) gets -2, -3 and so on.
  const stem = `${r.repoName.replace(/[^\w.-]/g, '_')}-${stampOf((t.now ?? (() => new Date()))())}-${given.slice(0, 7).replace(/[^\w]/g, '_')}`;
  let logFile = join(logDir, `${stem}.log`);
  for (let n = 2; existsSync(logFile); n++) logFile = join(logDir, `${stem}-${n}.log`);
  appendFileSync(logFile, '');
  r.onLog?.(logFile);

  // Every printed or logged text goes through redact, with the token once it has been read.
  const secrets: string[] = [];
  let error: string | null = null;
  let restart = false;
  let alreadyRunning = false;
  /** An ok step's note for the job (restart-self: ARIADNE already runs it), or null. */
  let okNote: string | null = null;
  const log = (text: string): void => appendFileSync(logFile, `${redact(text, secrets)}\n`);
  const line = (text: string): void => {
    log(text);
    const shown = redact(text, secrets);
    if (error === null && shown.startsWith('failed')) error = shown;
    r.say(shown);
  };
  const finish = (text: string, diagnosis?: LiveDiagnosis): DeployOutcome => {
    log(text);
    return {
      ok: error === null,
      text: redact(`${text}\nlog: ${logFile}`, secrets),
      log: logFile,
      error,
      restart: error === null && restart,
      alreadyRunning: error === null && alreadyRunning,
      ...(diagnosis === undefined ? {} : { diagnosis }),
    };
  };
  /** A failed command's output, as the job keeps it: hidden, then its last lines. */
  let failedOutput: string | null = null;
  /**
   * Text from outside (a command's output, an HTTP body) is hidden where it comes in, before anything cuts it short:
   * a token cut in two would no longer match, and its first part would show.
   */
  const hide = (text: string): string => redact(text, secrets);
  const exec: Exec = async (file, args, opts) => {
    const res = await t.exec(file, args, opts);
    return { ...res, stdout: hide(res.stdout), stderr: hide(res.stderr) };
  };
  const bodyOf = async (res: Response): Promise<string> => hide(await res.text());
  const logResult = (what: string, res: ExecResult): void =>
    log([`$ ${what}`, `exit ${res.code}`, ...(res.stdout ? ['stdout:', res.stdout.trimEnd()] : []), ...(res.stderr ? ['stderr:', res.stderr.trimEnd()] : [])].join('\n'));
  const git = async (args: string[]): Promise<ExecResult> => {
    const res = await exec('git', args, { cwd: r.repoPath });
    logResult(`git ${args.join(' ')}`, res);
    return res;
  };

  line(`deploy ${r.repoName} ${given.slice(0, 7)}${r.dryRun ? ' (dry run: nothing is changed)' : ''}`);
  log(`repo ${r.repoPath}`);
  // The sha goes into git as an argument: nothing but a sha is taken.
  if (!isShaLike(given)) {
    line(`failed ${given}: it isn't a commit's sha`);
    return finish('stopped before step 1');
  }
  const problem = checkRecipe(r.config.deploy);
  if (problem) {
    line(`failed recipe: ${problem}`);
    return finish('stopped before step 1');
  }
  const recipe = r.config.deploy as DeployRecipe;
  const has = (type: DeployStep['type']): boolean => recipe.steps.some((s) => s.type === type);

  try {
    // The token is read before step 1, so a step that prints it earlier is hidden too.
    let token: string | null = null;
    let tokenProblem: string | null = null;
    if (has('netlify')) {
      try {
        token = readNetlifyToken(t.appData);
        secrets.push(token);
      } catch (err) {
        tokenProblem = messageOf(err);
      }
    }

    let trunk = '';
    let fetched = false;
    if (has('ff-trunk')) {
      trunk = await resolveTrunk(exec, r.repoPath, r.config);
      // The one fetch, before <sha> is looked up, so a commit merged on the remote is known here. ff-trunk then works
      // from it. A dry run doesn't fetch.
      if (!r.dryRun) {
        await fetchTrunk(exec, r.repoPath, trunk);
        log(`fetched origin/${trunk}`);
        fetched = true;
      }
    }

    const shaRes = await git(['rev-parse', '--verify', '--quiet', `${given}^{commit}`]);
    const asked = shaRes.stdout.trim();
    if (shaRes.code !== 0 || !/^[0-9a-f]{40}$/.test(asked)) {
      line(`failed ${given.slice(0, 7)}: it isn't a commit in ${r.repoPath}${r.dryRun ? ' (a dry run doesn\'t fetch: git fetch, then try again)' : ''}`);
      return finish('stopped before step 1');
    }
    // Two jobs merged close together: the other's deploy moved the trunk past this commit. What a deploy puts live is the
    // trunk, so it goes on with the trunk's tip, which has this commit in it. Deploying the older commit would undo the
    // other job's deploy.
    const sha = trunk ? await trunkTipHaving(git, trunk, asked) : asked;
    if (sha !== asked) line(`${trunk} is already at ${sha.slice(0, 7)}, which has ${asked.slice(0, 7)} in it: deploying ${sha.slice(0, 7)}`);

    // <from> is read once, now: pi5's HEAD moves during the deploy, and every `when` is decided against this answer.
    const fromRes = await runCommand(exec, r.repoPath, recipe.deployedSha).catch((err: unknown) => ({ code: -1, stdout: '', stderr: hide(messageOf(err)) }));
    logResult(`deployedSha: ${describeCommand(recipe.deployedSha)}`, fromRes);
    const from = fromRes.stdout.trim().toLowerCase();
    if (fromRes.code !== 0) {
      line(`failed deployedSha: exit ${fromRes.code}${lastLine(fromRes.stderr || fromRes.stdout) ? `: ${lastLine(fromRes.stderr || fromRes.stdout)}` : ''}`);
      return finish('stopped before step 1');
    }
    if (!/^[0-9a-f]{40}$/.test(from)) {
      line(`failed deployedSha: its answer "${from.slice(0, 60)}" isn't a 40-character commit sha`);
      return finish('stopped before step 1');
    }
    const haveLive = async (): Promise<boolean> => (await git(['cat-file', '-e', `${from}^{commit}`])).code === 0;
    if (!(await haveLive())) {
      // A commit merged on the remote since the last fetch is the usual reason, so fetch first (a recipe with no
      // ff-trunk step hasn't yet; a dry run never does) and look again.
      if (!fetched && !r.dryRun) {
        try {
          const fetchFrom = trunk || (await resolveTrunk(exec, r.repoPath, r.config));
          await fetchTrunk(exec, r.repoPath, fetchFrom);
          log(`fetched origin/${fetchFrom}`);
        } catch (err) {
          log(`couldn't fetch: ${hide(messageOf(err))}`);
        }
      }
    }
    if (!(await haveLive())) {
      // Still missing: ask the host about it, reads only, and say which case it is.
      const diagnosis = await diagnoseHost(exec, r.repoPath, r.config, recipe, from);
      log(`diagnosis: ${JSON.stringify(diagnosis)}`);
      line(`failed deployedSha: ${diagnosisLine(diagnosis, r.repoPath)}`);
      return finish('stopped before step 1', diagnosis);
    }
    let files: string[] = [];
    if (from !== sha) {
      const diff = await git(['diff', '--name-only', from, sha]);
      if (diff.code !== 0) {
        line(`failed changed files: git diff ${from.slice(0, 7)} ${sha.slice(0, 7)} failed: ${lastLine(diff.stderr)}`);
        return finish('stopped before step 1');
      }
      files = diff.stdout.split(/\r?\n/).map((f) => f.trim()).filter(Boolean);
    }
    const p: Placeholders = { sha, sha7: sha.slice(0, 7), from };
    line(`live is ${from.slice(0, 7)}; ${files.length} file${files.length === 1 ? '' : 's'} changed since`);

    for (const [index, step] of recipe.steps.entries()) {
      const decided = matchesWhen(step.when, files);
      const why = step.when ? `: ${decided.why}` : '';
      if (!decided.run) {
        line(`${r.dryRun ? 'would skip ' : 'skipped'} ${step.name}${why}`);
        r.onStep?.(index, 'skipped', decided.why);
        continue;
      }
      log(`\n== ${step.name} (${step.type})`);
      if (r.dryRun) {
        // Reads only: ff-trunk says what it would refuse; nothing is pushed, fetched, merged, built or uploaded.
        const refusal =
          step.type === 'ff-trunk'
            ? await ffTrunk(git, trunk, sha, true)
            : step.type === 'netlify'
              ? tokenProblem
              : step.type === 'restart-self' && !r.restartSelf
                ? RESTART_ONLY_IN_APP
                : null;
        if (step.type === 'run' || step.type === 'ssh') log(`would run: ${describeCommand(stepCommand(step, p))}`);
        line(refusal ? `would fail  ${step.name}: ${refusal} (a real deploy stops here)` : `would run   ${step.name}${why}`);
        continue;
      }
      let failure: string | null;
      failedOutput = null;
      okNote = null;
      r.onStep?.(index, 'running', null);
      try {
        failure = await runStep(step);
      } catch (err) {
        failure = hide(messageOf(err));
      }
      if (failure !== null) {
        line(`failed ${step.name}: ${failure}`);
        r.onStep?.(index, 'failed', failedOutput ? `${failure}\n${failedOutput}` : failure);
        return finish(`stopped at ${step.name}: nothing after it ran`);
      }
      line(`ran ${step.name}`);
      r.onStep?.(index, 'ok', okNote);
    }
    return finish(r.dryRun ? 'dry run: nothing was changed' : `deployed ${r.repoName} at ${sha.slice(0, 7)}`);

    async function runStep(step: DeployStep): Promise<string | null> {
      switch (step.type) {
        case 'ff-trunk':
          return ffTrunk(git, trunk, sha, false);
        case 'run':
        case 'ssh': {
          const c = stepCommand(step, p);
          const res = await runCommand(exec, r.repoPath, c);
          logResult(describeCommand(c), res);
          const output = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');
          failedOutput = output ? output.split(/\r?\n/).slice(-OUTPUT_LINES).join('\n') : null;
          if (res.code !== 0) return `exit ${res.code}${lastLine(res.stderr || res.stdout) ? `: ${lastLine(res.stderr || res.stdout)}` : ''}`;
          if (step.expect !== undefined) {
            const want = fill(step.expect, p);
            if (!res.stdout.trim().includes(want)) return `its output doesn't show ${want} (it was "${lastLine(res.stdout)}")`;
          }
          return null;
        }
        case 'netlify':
          if (token === null) return tokenProblem ?? 'no Netlify token';
          return netlify(step, token);
        case 'restart-self': {
          if (!r.restartSelf) return RESTART_ONLY_IN_APP;
          let last: number | null = null;
          const said = await r.restartSelf((count) => {
            if (count === last || count === 0) return;
            last = count;
            log(`waiting for ${count} running step${count === 1 ? '' : 's'} to finish before restarting`);
          });
          if (said === 'not-needed') {
            okNote = `ARIADNE already runs ${sha.slice(0, 7)}: no restart needed`;
            log(okNote);
            alreadyRunning = true;
            return null;
          }
          log(`restarting ARIADNE with ${sha.slice(0, 7)}`);
          restart = true;
          return null;
        }
        case 'check-url':
          return checkUrl(fill(step.url, p), step.contains === undefined ? null : fill(step.contains, p), (step.withinSeconds ?? DEFAULT_WITHIN_SECONDS) * 1000);
      }
    }

    async function netlify(step: Extract<DeployStep, { type: 'netlify' }>, bearer: string): Promise<string | null> {
      const folder = resolve(r.repoPath, fill(step.folder, p));
      if (!existsSync(folder) || !statSync(folder).isDirectory()) return `${step.folder} isn't there: build it first`;
      const names = listFiles(folder);
      const pattern = fill(step.check, p);
      const matches = names.filter((n) => (pattern.includes('*') ? pathMatches(pattern, n) : n === pattern));
      if (matches.length !== 1) return `check ${pattern} matches ${matches.length} files in ${step.folder}, not one`;
      const zip = zipFiles(names.map((name) => ({ name, data: readFileSync(join(folder, ...name.split('/'))) })));
      log(`zip of ${step.folder}: ${names.length} files, ${zip.length} bytes`);
      const auth = { Authorization: `Bearer ${bearer}` };
      const site = encodeURIComponent(step.site);
      const posted = await t.fetch(`${api}/sites/${site}/deploys`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/zip' },
        body: new Uint8Array(zip),
        signal: AbortSignal.timeout(NETLIFY_READY_MS),
      });
      let text = await bodyOf(posted);
      log(`POST ${api}/sites/${site}/deploys: ${posted.status}\n${text}`);
      if (!posted.ok) return `Netlify answered ${posted.status}: ${lastLine(text).slice(0, 120)}`;
      let d = parseDeploy(text);
      const id = d?.id;
      if (!d || !id) return "Netlify's answer had no deploy id";
      const deadline = clock() + NETLIFY_READY_MS;
      while (d.state !== 'ready') {
        if (d.state === 'error') return `Netlify's deploy failed: ${d.error_message ?? 'no reason given'}`;
        if (clock() >= deadline) return `Netlify's deploy was still ${d.state ?? 'unknown'} after ${NETLIFY_READY_MS / 60_000} minutes`;
        await sleep(everyMs);
        const got = await t.fetch(`${api}/deploys/${encodeURIComponent(id)}`, { headers: auth, signal: AbortSignal.timeout(30_000) });
        text = await bodyOf(got);
        log(`GET deploy ${id}: ${got.status}\n${text}`);
        if (!got.ok) return `Netlify answered ${got.status} about deploy ${id}`;
        d = parseDeploy(text) ?? { id, state: 'unknown' };
      }
      const base = d.ssl_url ?? d.url;
      if (!base) return "Netlify's deploy is ready but its answer had no site URL";
      const url = `${base.replace(/\/+$/, '')}/${(matches[0] as string).split('/').map(encodeURIComponent).join('/')}`;
      const res = await t.fetch(url, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(30_000) });
      log(`GET ${url}: ${res.status}`);
      if (res.status !== 200) return `${url} answered ${res.status}`;
      return null;
    }

    async function checkUrl(url: string, want: string | null, withinMs: number): Promise<string | null> {
      const deadline = clock() + withinMs;
      let last = '';
      for (;;) {
        try {
          const res = await t.fetch(url, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(30_000) });
          const body = await bodyOf(res);
          log(`GET ${url}: ${res.status}\n${body.slice(0, 2000)}`);
          if (res.status === 200 && (want === null || body.includes(want))) return null;
          last = res.status === 200 ? `answered 200 without ${want}` : `answered ${res.status}`;
        } catch (err) {
          last = `couldn't be reached (${messageOf(err)})`;
          log(`GET ${url}: ${last}`);
        }
        const left = deadline - clock();
        if (left <= 0) return `${url} ${last}, still after ${Math.round(withinMs / 1000)} s`;
        await sleep(Math.min(everyMs, left));
      }
    }
  } catch (err) {
    line(`failed: ${messageOf(err)}`);
    return finish('stopped');
  }
}

/** Why restart-self fails outside a merged job's deploy in the app. */
export const RESTART_ONLY_IN_APP = "restart-self runs only in a merged job's deploy in the app, not ctl deploy or the dev host: restart ARIADNE by hand";

/**
 * The local trunk's tip when it is past `sha` with `sha` in its history and has nothing origin lacks (so the tip is on
 * origin); otherwise `sha`, and ff-trunk judges it as it always has.
 */
async function trunkTipHaving(git: (args: string[]) => Promise<ExecResult>, trunk: string, sha: string): Promise<string> {
  const local = `refs/heads/${trunk}`;
  const tip = (await git(['rev-parse', '--verify', '--quiet', local])).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(tip) || tip === sha) return sha;
  if ((await git(['merge-base', '--is-ancestor', sha, local])).code !== 0) return sha;
  if ((await git(['merge-base', '--is-ancestor', local, `refs/remotes/origin/${trunk}`])).code !== 0) return sha;
  return tip;
}

const OWN_COMMITS_SHOWN = 3;
const OWN_SUBJECT_MAX = 70;
const SESSION_MAY_BE_WORKING_MS = 15 * 60_000;

/** A commit's age in words: "just now", "5 minutes ago", "2 hours ago", "3 days ago". */
function ageSaid(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'just now';
  const plural = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  if (minutes < 60) return plural(minutes, 'minute');
  if (minutes < 24 * 60) return plural(Math.floor(minutes / 60), 'hour');
  return plural(Math.floor(minutes / (24 * 60)), 'day');
}

/**
 * The commits the local trunk has that origin lacks, in words, as ` (abc1234 "subject", Author, 3 minutes ago)`: the
 * three newest, then how many more. A commit made in the last quarter hour says a session may still be working in the
 * checkout (the one sign of that ARIADNE can read there). Empty when git can't say, so the refusal stands as it was.
 */
async function ownCommitsSaid(git: (args: string[]) => Promise<ExecResult>, origin: string, local: string, count: number): Promise<string> {
  const log = await git(['log', '--abbrev=7', '--format=%h%x1f%s%x1f%an%x1f%ct', `${origin}..${local}`]);
  if (log.code !== 0) return '';
  const commits = log.stdout.split(/\r?\n/).filter(Boolean).map((line) => line.split('\x1f'));
  const shown: string[] = [];
  let newestMs = Number.POSITIVE_INFINITY;
  for (const [i, parts] of commits.entries()) {
    const [sha, subject, author, seconds] = parts;
    const when = Number(seconds) * 1000;
    if (sha === undefined || subject === undefined || author === undefined || !Number.isFinite(when)) return '';
    if (i === 0) newestMs = Date.now() - when;
    if (i < OWN_COMMITS_SHOWN) {
      const title = subject.length > OWN_SUBJECT_MAX ? `${subject.slice(0, OWN_SUBJECT_MAX - 1)}…` : subject;
      shown.push(`${sha} "${title}", ${author}, ${ageSaid(Date.now() - when)}`);
    }
  }
  if (shown.length === 0) return '';
  const more = count - shown.length;
  const said = [shown.join('; ')];
  if (more > 0) said.push(`and ${more} more`);
  if (newestMs < SESSION_MAY_BE_WORKING_MS) said.push('made minutes ago, so a session may still be working in this checkout');
  return ` (${said.join('; ')})`;
}

/** ff-trunk's checks, then (not in a dry run) the fast-forward. The trunk was fetched before step 1. */
async function ffTrunk(git: (args: string[]) => Promise<ExecResult>, trunk: string, sha: string, dryRun: boolean): Promise<string | null> {
  const origin = `refs/remotes/origin/${trunk}`;
  const local = `refs/heads/${trunk}`;
  const sha7 = sha.slice(0, 7);
  if ((await git(['rev-parse', '--verify', '--quiet', origin])).code !== 0) return `there's no origin/${trunk} here: git fetch first`;
  const onRemote = await git(['merge-base', '--is-ancestor', sha, origin]);
  if (onRemote.code !== 0) return `${sha7} isn't on origin/${trunk}`;
  if ((await git(['rev-parse', '--verify', '--quiet', local])).code !== 0) return `there's no local ${trunk} branch`;
  const own = (await git(['rev-list', `${origin}..${local}`])).stdout.split(/\r?\n/).filter(Boolean);
  if (own.length > 0) {
    const said = `the local ${trunk} has ${own.length} commit${own.length === 1 ? '' : 's'} origin/${trunk} doesn't: push or move ${own.length === 1 ? 'it' : 'them'} first`;
    return said + (await ownCommitsSaid(git, origin, local, own.length));
  }
  const head = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  if (head !== trunk) return `the checkout has ${head || 'a detached HEAD'} checked out, not ${trunk}`;
  if ((await git(['merge-base', '--is-ancestor', local, sha])).code !== 0) {
    return `the local ${trunk} is already past ${sha7}: to deploy an older commit, check it out by hand first`;
  }
  const clash = await checkoutClash(git, sha);
  if (clash !== null) return clash;
  if (dryRun) return null;
  const merged = await git(['merge', '--ff-only', sha]);
  if (merged.code !== 0) return mergeFailure(merged.stderr || merged.stdout);
  const now = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  return now === sha ? null : `HEAD is ${now.slice(0, 7)} after the fast-forward, not ${sha7}`;
}

/**
 * What the checkout holds that the fast-forward to `sha` would overwrite, in a line, or null. Reads only: a file the
 * checkout has changed (or staged, or left untracked) that `sha` also changes is where git itself would refuse, so it is
 * said before anything runs, with the same words as `mergeFailure`. Anything else in the checkout is left alone.
 */
async function checkoutClash(git: (args: string[]) => Promise<ExecResult>, sha: string): Promise<string | null> {
  const status = await git(['status', '--porcelain', '-z', '--untracked-files=all']);
  const diff = await git(['diff', '--name-only', '-z', 'HEAD', sha]);
  if (status.code !== 0 || diff.code !== 0) return null;
  const incoming = new Set(diff.stdout.split('\0').filter(Boolean));
  const changed: string[] = [];
  const untracked: string[] = [];
  const entries = status.stdout.split('\0').filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    const code = entries[i]!.slice(0, 2);
    const path = entries[i]!.slice(3);
    // A rename or copy is followed by its source's path.
    if (/[RC]/.test(code)) i++;
    if (!incoming.has(path)) continue;
    (code === '??' ? untracked : changed).push(path);
  }
  if (changed.length > 0) return `local changes in ${fileList(changed)}: commit, stash or undo them in the checkout, then Deploy now`;
  if (untracked.length > 0) return `untracked files in the way: ${fileList(untracked)}: move them out of the checkout, then Deploy now`;
  return null;
}

/**
 * What a deploy of `sha` would refuse in the checkout (ff-trunk's own checks, as a dry run makes them), or null: said
 * while the deploy card asks, so it needn't be pressed to find out. Fetches the trunk first, as the deploy does. Null too
 * when it can't tell (no fast-forward step, no network, a commit it doesn't know): only a certain refusal is worth saying.
 */
export async function preflightDeploy(exec: Exec, repoPath: string, config: RepoConfig, sha: string): Promise<string | null> {
  if (!config.deploy?.steps.some((s) => s.type === 'ff-trunk')) return null;
  const git = (args: string[]): Promise<ExecResult> => exec('git', args, { cwd: repoPath });
  try {
    const trunk = await resolveTrunk(exec, repoPath, config);
    await fetchTrunk(exec, repoPath, trunk);
    const asked = (await git(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])).stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(asked)) return null;
    return await ffTrunk(git, trunk, await trunkTipHaving(git, trunk, asked), true);
  } catch {
    return null;
  }
}

/** The host's own checks, asked through ssh as the recipe's own host steps are: the user's ssh login, nothing stored. */
function onHost(exec: Exec, repoPath: string, host: string, command: string): Promise<ExecResult> {
  return runCommand(exec, repoPath, { host, command });
}

/**
 * Why the live commit isn't in the checkout, after a fetch didn't bring it (the first part of the deployedSha check's
 * failure): reads only, on the host through ssh and in this checkout. It asks the host for the live commit's recent log
 * (tree, parents, subject), its branch, HEAD and any uncommitted change to a tracked file, and the trunk's recent log
 * here, then `diagnoseLive` says which case it is. Never throws: what it couldn't read is the `unknown` case, with why.
 * It needs the recipe's `deployedSha.checkout` (the host's path); without one it says so.
 */
export async function diagnoseHost(exec: Exec, repoPath: string, config: RepoConfig, recipe: DeployRecipe, live: string): Promise<LiveDiagnosis> {
  const host = recipe.deployedSha.host ?? null;
  const unknown = (why: string): LiveDiagnosis => ({ case: 'unknown', host, live, why });
  const checkout = recipe.deployedSha.checkout;
  if (host === null) return unknown('deployedSha runs on this laptop, so there is no other checkout to compare it with');
  if (checkout === undefined) {
    return unknown(`repos.json's deployedSha has no "checkout" (the path of ${host}'s checkout, like /mnt/data/nuero), so ARIADNE can't ask ${host} about it`);
  }
  if (!isHostName(host) || !isHostPath(checkout)) return unknown(`${host}:${checkout} isn't a plain ssh host and absolute path`);
  const asked = async (what: string, run: () => Promise<ExecResult>): Promise<string | { why: string }> => {
    let res: ExecResult;
    try {
      res = await run();
    } catch (err) {
      return { why: `${what} couldn't run: ${messageOf(err)}` };
    }
    if (res.code !== 0) return { why: `${what} failed (exit ${res.code}${lastLine(res.stderr || res.stdout) ? `: ${lastLine(res.stderr || res.stdout)}` : ''})` };
    return res.stdout;
  };
  try {
    const trunk = await resolveTrunk(exec, repoPath, config);
    const ref = `refs/remotes/origin/${trunk}`;
    const trunkText = await asked(`git log of origin/${trunk}`, () => exec('git', ['log', `-n${TRUNK_LOG_MAX}`, '--format=%H %T %P', ref, '--'], { cwd: repoPath }));
    if (typeof trunkText !== 'string') return unknown(trunkText.why);
    const trunkLog = parseTrunkLog(trunkText);
    if (trunkLog === null) return unknown(`git log of origin/${trunk} wasn't in the form ARIADNE reads`);
    const hostText = await asked(`git log on ${host}`, () =>
      onHost(exec, repoPath, host, `git -C '${checkout}' log -n ${HOST_LOG_MAX} --format='%H%x09%T%x09%P%x09%s' ${live} --`),
    );
    if (typeof hostText !== 'string') return unknown(hostText.why);
    const hostLog = parseHostLog(hostText);
    if (hostLog === null) return unknown(`${host}'s answer to git log wasn't in the form ARIADNE reads`);
    const stateText = await asked(`reading ${host}'s checkout`, () =>
      onHost(
        exec,
        repoPath,
        host,
        `cd '${checkout}' || exit 1; echo "branch=$(git symbolic-ref --short -q HEAD)"; echo "head=$(git rev-parse HEAD)"; git status --porcelain --untracked-files=no`,
      ),
    );
    if (typeof stateText !== 'string') return unknown(stateText.why);
    const state = parseHostState(stateText);
    if (state === null) return unknown(`${host}'s answer about its checkout wasn't in the form ARIADNE reads`);
    // Which of the host's commits this checkout has: one batch check, no walking.
    const checked = await asked('checking which of its commits are here', () =>
      exec('git', ['cat-file', '--batch-check'], { cwd: repoPath, input: `${hostLog.map((c) => c.sha).join('\n')}\n` }),
    );
    if (typeof checked !== 'string') return unknown(checked.why);
    const localHas = new Set(
      checked
        .split(/\r?\n/)
        .filter((l) => / commit \d+$/.test(l))
        .map((l) => l.split(' ')[0] as string),
    );
    return diagnoseLive({ host, checkout, trunk, live, hostLog, state, trunkLog, localHas });
  } catch (err) {
    return unknown(messageOf(err));
  }
}

export interface RealignOutcome {
  ok: boolean;
  host: string;
  /** The commit the host's branch moves to (the diagnosis' match). */
  to: string;
  /** What was shown on the card and run, in order. */
  commands: string[];
  /** What came of it: why it was refused, or what ran. */
  result: string;
}

/**
 * Realign: moves the host checkout's one branch from the live commit to the trunk's commit with the same tree and
 * parent. Run only on Nick's press. It trusts nothing stored: it reads the live commit and the diagnosis again, and goes
 * on only if the host still shows exactly the same content under another commit id (`diagnoseLive`'s same-content, with
 * nothing refusing it), the live commit is the one the card showed, and the match is the commit it offered. Then two
 * commands, both built by `realignPushArgs` and `realignHostCommand` (so never forced): a push of the matching commit to
 * a ref of its own on the host, and the host's guarded `update-ref`, which checks the trees and that no tracked file has
 * an uncommitted change again, on the host, at the moment it moves the pointer. Never throws. Appends to `logFile`.
 */
export async function realignHost(
  t: { exec: Exec },
  r: { repoPath: string; config: RepoConfig; live: string; to: string; logFile?: string | null },
): Promise<RealignOutcome> {
  const log = (text: string): void => {
    if (r.logFile) {
      try {
        appendFileSync(r.logFile, `${text}\n`);
      } catch {
        // The job's record has it too.
      }
    }
  };
  let host = '';
  let commands: string[] = [];
  const refuse = (result: string): RealignOutcome => {
    log(`realign refused: ${result}`);
    return { ok: false, host, to: r.to, commands, result };
  };
  try {
    const problem = checkRecipe(r.config.deploy);
    if (problem) return refuse(`the deploy recipe in repos.json: ${problem}`);
    const recipe = r.config.deploy as DeployRecipe;
    host = recipe.deployedSha.host ?? '';
    log(`\n== realign ${host} to ${r.to.slice(0, 7)} (the live commit was ${r.live.slice(0, 7)})`);
    // The live commit now, asked the way the check asks it: it must still be the one the card showed.
    const now = await runCommand(t.exec, r.repoPath, recipe.deployedSha);
    if (now.code !== 0) return refuse(`deployedSha failed (exit ${now.code}): ${lastLine(now.stderr || now.stdout)}`);
    if (now.stdout.trim().toLowerCase() !== r.live) return refuse(`the live commit is no longer ${r.live.slice(0, 7)} (it says ${now.stdout.trim().slice(0, 40)}): nothing was changed`);
    const diagnosis = await diagnoseHost(t.exec, r.repoPath, r.config, recipe, r.live);
    if (diagnosis.case !== 'same-content') return refuse(diagnosisLine(diagnosis, r.repoPath));
    if (diagnosis.refused !== null) return refuse(diagnosis.refused);
    if (diagnosis.match !== r.to) return refuse(`the matching commit is now ${diagnosis.match.slice(0, 7)}, not ${r.to.slice(0, 7)}: nothing was changed`);
    const plan = diagnosis.plan;
    commands = realignLines(plan);
    const env = { ...process.env, ...GIT_NO_PROMPT, GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' };
    log(`$ ${commands[0]}`);
    const pushed = await t.exec('git', realignPushArgs(plan), { cwd: r.repoPath, env });
    log([`exit ${pushed.code}`, pushed.stdout.trim(), pushed.stderr.trim()].filter(Boolean).join('\n'));
    if (pushed.code !== 0) return refuse(`pushing ${plan.match.slice(0, 7)} to ${host} failed: ${lastLine(pushed.stderr || pushed.stdout) || `exit ${pushed.code}`}`);
    log(`$ ${commands[1]}`);
    const moved = await onHost(t.exec, r.repoPath, host, realignHostCommand(plan));
    log([`exit ${moved.code}`, moved.stdout.trim(), moved.stderr.trim()].filter(Boolean).join('\n'));
    if (moved.code !== 0) {
      return refuse(`${host} refused: its checks failed, so its branch was not moved${lastLine(moved.stderr || moved.stdout) ? ` (${lastLine(moved.stderr || moved.stdout)})` : ''}`);
    }
    const result = `moved ${plan.branch} on ${host} from ${plan.live.slice(0, 7)} to ${plan.match.slice(0, 7)}: same file tree, no file changed; the old commit stays in ${host}'s reflog`;
    log(result);
    return { ok: true, host, to: r.to, commands, result };
  } catch (err) {
    return refuse(messageOf(err));
  }
}

/** Up to five files by name, then a count. */
function fileList(files: string[]): string {
  return files.length > 5 ? `${files.slice(0, 5).join(', ')} and ${files.length - 5} more` : files.join(', ');
}

/**
 * Why `git merge --ff-only` refused, in a line. git lists the files a merge would overwrite under a heading and ends
 * with "Aborting", which says nothing: the files are the reason ("local changes in .claude/memory/mistakes.md").
 * Otherwise its first error line, not the last.
 */
export function mergeFailure(output: string): string {
  const lines = output.split(/\r?\n/);
  const filesUnder = (heading: RegExp): string[] => {
    const at = lines.findIndex((l) => heading.test(l));
    if (at === -1) return [];
    const files: string[] = [];
    for (const l of lines.slice(at + 1)) {
      if (!/^\s+\S/.test(l)) break;
      files.push(l.trim());
    }
    return files;
  };
  const changed = filesUnder(/local changes to the following files would be overwritten/i);
  if (changed.length > 0) return `local changes in ${fileList(changed)}: commit, stash or undo them in the checkout, then Deploy now`;
  const untracked = filesUnder(/untracked working tree files would be (overwritten|removed)/i);
  if (untracked.length > 0) return `untracked files in the way: ${fileList(untracked)}: move them out of the checkout, then Deploy now`;
  const said = lines.map((l) => l.trim()).filter((l) => l && !/^aborting$/i.test(l));
  const error = said.find((l) => /^(error|fatal):/i.test(l)) ?? said[0] ?? '';
  return `git merge --ff-only failed${error ? `: ${error.replace(/^(error|fatal):\s*/i, '').slice(0, 200)}` : ''}`;
}

function stepCommand(step: Extract<DeployStep, { type: 'run' | 'ssh' }>, p: Placeholders): DeployCommand {
  return step.type === 'ssh' ? { host: step.host, command: fill(step.command, p) } : { command: fill(step.command, p) };
}

function describeCommand(c: DeployCommand): string {
  return c.host ? `ssh ${c.host} ${c.command}` : c.command;
}

/**
 * A recipe's command. On this laptop it is Nick's own line from repos.json, so it goes through the shell as he'd type
 * it (as the repo's setup does: npm is a .cmd on Windows), in the repo's folder. Through ssh there is no local shell:
 * the command reaches the host's shell as written (`$PATH` included). `-n` so a remote program never waits on stdin,
 * BatchMode so a missing key fails instead of asking for a password nobody sees.
 */
function runCommand(exec: Exec, repoPath: string, c: DeployCommand): Promise<ExecResult> {
  if (c.host) return exec('ssh', ['-n', '-o', 'BatchMode=yes', c.host, c.command]);
  const [file, args] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', `"${c.command}"`]] : ['sh', ['-c', c.command]];
  return exec(file, args, { cwd: repoPath, verbatim: true });
}

interface NetlifyDeploy {
  id?: string;
  state?: string;
  error_message?: string;
  ssl_url?: string;
  url?: string;
}

function parseDeploy(text: string): NetlifyDeploy | null {
  try {
    const d = JSON.parse(text) as unknown;
    return typeof d === 'object' && d !== null ? (d as NetlifyDeploy) : null;
  } catch {
    return null;
  }
}

/**
 * The Netlify CLI's token, from its own login (`users[userId].auth.token` in netlify/Config/config.json under
 * %APPDATA%). Read at run time, never kept. No error repeats any of the file's text.
 */
export function readNetlifyToken(appData: string | undefined): string {
  if (!appData) throw new Error("APPDATA isn't set, so the Netlify login can't be found");
  const file = join(appData, 'netlify', 'Config', 'config.json');
  if (!existsSync(file)) throw new Error(`no Netlify login: ${file} isn't there (netlify login makes it)`);
  let config: { userId?: string; users?: Record<string, { auth?: { token?: unknown } } | undefined> };
  try {
    config = JSON.parse(readFileSync(file, 'utf8')) as typeof config;
  } catch {
    throw new Error(`${file} doesn't parse`);
  }
  const users = config.users ?? {};
  const user = (config.userId ? users[config.userId] : undefined) ?? Object.values(users).find((u) => typeof u?.auth?.token === 'string');
  const token = user?.auth?.token;
  if (typeof token !== 'string' || token.trim() === '') throw new Error(`no Netlify token in ${file}: run netlify login`);
  return token.trim();
}

/** Every file under a folder, as paths relative to it with `/` separators, sorted. */
export function listFiles(folder: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(folder, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(join(folder, e.name), rel));
    else if (e.isFile()) out.push(rel);
  }
  return out.sort();
}

/**
 * A zip of the files, built here (deflate and crc32 from node:zlib), so there's no tar or Python to get wrong: entry
 * names use `/`, as Python's zipfile writes them. Netlify rejects or misplaces entries named with `\`.
 */
export function zipFiles(files: { name: string; data: Buffer }[]): Buffer {
  if (files.length > 0xffff) throw new Error('too many files for a zip without zip64');
  const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01: the same bytes for the same files
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name.replace(/\\/g, '/'), 'utf8');
    const packed = deflateRawSync(f.data);
    const crc = crc32(f.data) >>> 0;
    if (packed.length > 0xfffffffe || f.data.length > 0xfffffffe || offset > 0xfffffffe) throw new Error(`${f.name} is too big for a zip without zip64`);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4); // made by
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(0, 12);
    entry.writeUInt16LE(DOS_DATE, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(f.data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    // extra, comment, disk, internal and external attributes: 0
    entry.writeUInt32LE(offset, 42);
    locals.push(local, name, packed);
    central.push(entry, name);
    offset += local.length + name.length + packed.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}
