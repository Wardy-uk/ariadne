// A repo's deploy recipe (repos.json `deploy`), run by the app once a job's PR merges. These are the app's own
// commands, from Nick's own settings, not a step's: the step permission rules don't apply. Each step's output goes to
// a log under <data>/logs/, one per attempt; the job keeps one line per step and a failed step's last output.

import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DEPLOY_OUTPUT_LINES, type DeployStep, type Job, type DeployStepRecord, SHA_TOKEN, deployStepLine, isSha, shortSha } from '../core/job.js';
import type { Exec, ExecResult } from './exec.js';

/** Where deploy logs go: the only folder the window's Open log opens a file in. */
export function logsDir(dataDir: string): string {
  return join(dataDir, 'logs');
}

/**
 * The job's deploy log, for the window's Open log: only the path on its record, and only inside <data>/logs/, so the
 * window can never open anything else. Returns the path, or why not.
 */
export function deployLogOf(dataDir: string, job: Job): { path: string } | { why: string } {
  const log = job.deploy?.log ?? null;
  if (log === null) return { why: 'this job has no deploy log yet' };
  const path = resolve(log);
  const rel = relative(resolve(logsDir(dataDir)), path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return { why: `the deploy log isn't in ${logsDir(dataDir)}` };
  if (!existsSync(path)) return { why: `the deploy log is gone: ${path}` };
  return { path };
}

/** A new log for this attempt: `<data>/logs/deploy-<job>-<n>.log`, n counting up from 1. */
export function newDeployLog(dataDir: string, jobId: string): string {
  const dir = logsDir(dataDir);
  mkdirSync(dir, { recursive: true });
  for (let n = 1; ; n++) {
    const file = join(dir, `deploy-${jobId}-${n}.log`);
    if (!existsSync(file)) {
      writeFileSync(file, '');
      return file;
    }
  }
}

/** The lines a recipe shows before it runs. */
export function recipeLines(recipe: DeployStep[], sha: string | null, trunk: string): string[] {
  return recipe.map((s) => deployStepLine(s, sha, trunk));
}

export interface RecipeRun {
  recipe: DeployStep[];
  sha: string;
  /** The repo's checkout, where every step runs. */
  checkout: string;
  trunk: string;
  logFile: string;
  env?: NodeJS.ProcessEnv;
  /** Each step's state as it changes, and how many steps restart-self is waiting on. */
  onProgress: (steps: DeployStepRecord[], waitingFor: number | null) => void;
  /**
   * restart-self: resolves once the app may restart (no step running), reporting the count it waits on meanwhile.
   * Throws with why the app can't restart itself (the dev host). The caller restarts the app once the run is recorded.
   */
  restartSelf: (waiting: (count: number) => void) => Promise<void>;
}

export interface RecipeResult {
  ok: boolean;
  steps: DeployStepRecord[];
  error: string | null;
  /** The recipe ended with restart-self, and every step passed: the caller restarts the app now. */
  restart: boolean;
}

/** Runs the recipe in order, stopping at the first step that fails. Never throws: a failure is in the result. */
export async function runRecipe(exec: Exec, r: RecipeRun): Promise<RecipeResult> {
  const steps: DeployStepRecord[] = r.recipe.map((s) => ({ line: deployStepLine(s, r.sha, r.trunk), state: 'pending', output: null }));
  const log = (text: string): void => appendFileSync(r.logFile, text.endsWith('\n') ? text : `${text}\n`);
  let waitingFor: number | null = null;
  const report = (): void => r.onProgress(steps.map((s) => ({ ...s })), waitingFor);
  log(`Deploy ${r.sha} in ${r.checkout}, ${new Date().toISOString()}`);
  if (!isSha(r.sha)) return { ok: false, steps, error: `${r.sha} is not a commit sha`, restart: false };

  for (const [i, step] of r.recipe.entries()) {
    const record = steps[i] as DeployStepRecord;
    record.state = 'running';
    report();
    log(`\n== ${record.line}`);
    let failure: string | null = null;
    try {
      if (step.type === 'restart-self') {
        await r.restartSelf((count) => {
          if (count === waitingFor) return;
          waitingFor = count;
          log(`waiting for ${count} running step(s) to finish before restarting`);
          report();
        });
        waitingFor = null;
        log(`restarting ARIADNE with ${shortSha(r.sha)}`);
      } else {
        failure = await (step.type === 'ff-trunk' ? ffTrunk(exec, r, log) : runCommand(exec, r, step.command, log));
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      log(failure);
    }
    if (failure !== null) {
      record.state = 'failed';
      record.output = lastLines(failure);
      waitingFor = null;
      report();
      return { ok: false, steps, error: `${record.line} failed`, restart: false };
    }
    record.state = 'ok';
    report();
  }
  return { ok: true, steps, error: null, restart: r.recipe.at(-1)?.type === 'restart-self' };
}

/** A failed step's output as the job keeps it: its last lines. */
function lastLines(text: string): string {
  return text.trim().split(/\r?\n/).slice(-DEPLOY_OUTPUT_LINES).join('\n');
}

function both(res: ExecResult): string {
  return [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');
}

/**
 * A `run` step: the command line with `<sha>` filled in, run by the system's shell in the checkout. Returns null, or
 * the output it failed with.
 */
async function runCommand(exec: Exec, r: RecipeRun, command: string, log: (t: string) => void): Promise<string | null> {
  const line = command.split(SHA_TOKEN).join(r.sha);
  const opts = { cwd: r.checkout, ...(r.env ? { env: r.env } : {}) };
  // cmd's /s takes the line inside the outer quotes as written, so its own quoting is kept.
  const res = process.platform === 'win32' ? await exec('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...opts, verbatim: true }) : await exec('sh', ['-c', line], opts);
  const out = both(res);
  if (out) log(out);
  if (res.code === 0) return null;
  log(`exit ${res.code}`);
  return `${out}\nexit ${res.code}`.trim();
}

/**
 * ff-trunk: fetches the trunk, then fast-forwards the checkout's trunk to the merge commit. Refused, with nothing
 * changed, if the checkout has uncommitted changes, is on another branch, or can't fast-forward. Never a reset, a
 * stash or a force. Returns null, or why it failed.
 */
async function ffTrunk(exec: Exec, r: RecipeRun, log: (t: string) => void): Promise<string | null> {
  const git = async (args: string[]): Promise<ExecResult> => {
    const res = await exec('git', args, { cwd: r.checkout, ...(r.env ? { env: r.env } : {}) });
    log(`$ git ${args.join(' ')}`);
    const out = both(res);
    if (out) log(out);
    return res;
  };
  const fetched = await git(['fetch', 'origin', `+refs/heads/${r.trunk}:refs/remotes/origin/${r.trunk}`]);
  if (fetched.code !== 0) return `couldn't fetch ${r.trunk}: ${both(fetched)}`;
  const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const on = branch.stdout.trim();
  if (branch.code !== 0 || on !== r.trunk) {
    return `the checkout ${r.checkout} is on ${on || 'a detached HEAD'}, not ${r.trunk}: check out ${r.trunk} there, then Retry`;
  }
  // Untracked files don't stop a fast-forward; changes to tracked ones are the checkout's own work.
  const status = await git(['status', '--porcelain', '--untracked-files=no']);
  if (status.code !== 0) return `couldn't read the checkout's status: ${both(status)}`;
  if (status.stdout.trim()) {
    return `the checkout ${r.checkout} has uncommitted changes, so ${r.trunk} wasn't moved:\n${status.stdout.trim()}`;
  }
  const merged = await git(['merge', '--ff-only', r.sha]);
  if (merged.code !== 0) return `${r.trunk} in ${r.checkout} can't fast-forward to ${shortSha(r.sha)}: ${both(merged)}`;
  return null;
}
