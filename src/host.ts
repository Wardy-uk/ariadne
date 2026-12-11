// A dev host for the runner until the desktop app (slice 4): one long-running process that owns the jobs.
// Commands come from stdin, or from `npm run ctl -- <command>` (a localhost route that needs this run's token).
//
//   npm run host [-- --data <dir>] [--approval-minutes <n>]

import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { type Job, waitsOnYou } from './core/job.js';
import { type JobEvent, describeWait } from './core/machine.js';
import { Runner } from './runner/runner.js';
import { Store } from './store/store.js';

function option(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : (process.argv[i + 1] ?? fallback);
}

// Outside any folder with a CLAUDE.md: a step's session would load one from a parent folder of its worktree.
const dataDir = option('--data', join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'work-loop'));
const approvalMinutes = Number(option('--approval-minutes', '30'));
mkdirSync(dataDir, { recursive: true });

const token = randomBytes(16).toString('hex');
const store = new Store(join(dataDir, 'jobs.sqlite'));
const say = (text: string): void => console.log(`${new Date().toLocaleTimeString()}  ${text}`);

const runner = new Runner({
  store,
  dataDir,
  claude: { file: 'claude', args: [] },
  hookScript: fileURLToPath(new URL('../hook/permission-request.mjs', import.meta.url)),
  approvalTimeoutMs: approvalMinutes * 60_000,
  notify: (_jobId, text) => say(text),
  extraRoute: (req, res, body) => {
    if (req.method !== 'POST' || req.url !== '/control') return false;
    if (req.headers['x-work-loop-token'] !== token) {
      res.writeHead(403).end();
      return true;
    }
    res.writeHead(200, { 'content-type': 'text/plain' }).end(command(body.trim()));
    return true;
  },
});

/** One command line, as typed. Returns what to print. */
function command(line: string): string {
  const [verb = '', ...rest] = line.split(/\s+/);
  const arg = (i: number): string => rest[i] ?? '';
  const tail = (from: number): string => rest.slice(from).join(' ');
  const send = (event: JobEvent): string => runner.dispatch(arg(0), event) ?? 'ok';
  try {
    switch (verb) {
      case 'new':
      case 'ticket': {
        const ticketKey = verb === 'ticket' ? arg(0) : null;
        const [repo, request] = verb === 'ticket' ? [arg(1), tail(2)] : [arg(0), tail(1)];
        if (!repo || !request) return 'usage: new <repo> <request> | ticket <KEY> <repo> <request>';
        const id = `${(ticketKey ?? 'job').toLowerCase()}-${randomBytes(3).toString('hex')}`;
        runner.add({ id, request, kind: ticketKey ? 'ticket' : 'build', ticketKey, repoPath: repo });
        return `added ${id}`;
      }
      case 'jobs':
        return store.allJobs().map(describe).join('\n') || 'no jobs';
      case 'runs':
        return store
          .runsFor(arg(0))
          .map((r) => `${r.step} ${r.sessionId} ${r.outcome ?? 'running'} apiKeySource=${r.apiKeySource} turns=${r.numTurns} ms=${r.durationMs} ~$${r.costUsd}`)
          .join('\n');
      case 'approve':
      case 'deny':
        return runner.answerApproval(arg(0), verb === 'approve') ?? 'ok';
      case 'answer':
        return send({ type: 'QuestionAnswered', answer: tail(1) });
      case 'plan-ok':
        return send({ type: 'PlanApproved' });
      case 'plan-back':
        return send({ type: 'PlanRejected', feedback: tail(1) });
      case 'pr-ok':
        return send({ type: 'OpenPrApproved' });
      case 'findings':
        return send({ type: 'FindingsDecision', choice: arg(1) as 'fix-again' | 'open-pr-anyway' });
      case 'pr-found':
        return send({ type: 'PrFoundDecision', choice: arg(1) as 'carry-on' | 'start-again' });
      case 'resume':
        return send({ type: 'Resume' });
      case 'merged':
        return send({ type: 'PrMerged' });
      case 'quit':
        setTimeout(shutdown, 100); // after this reply has gone
        return 'bye';
      default:
        return 'commands: new, ticket, jobs, runs, approve, deny, answer, plan-ok, plan-back, pr-ok, findings, pr-found, resume, merged, quit';
    }
  } catch (err) {
    return `error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function describe(job: Job): string {
  const state = job.running ? `running ${job.step}` : (job.step ?? '');
  const lines = [`${job.id}  ${job.stage}  ${state}${waitsOnYou(job) ? '  WAITS ON YOU' : ''}  ${job.request.slice(0, 60)}`];
  if (job.waiting) lines.push(`    waiting: ${describeWait(job.waiting)}`);
  for (const a of job.approvals) lines.push(`    approval ${a.id}: ${a.summary}`);
  if (job.stopped) lines.push(`    stopped: ${job.stopped.reason}`);
  if (job.prUrl) lines.push(`    PR: ${job.prUrl}`);
  return lines.join('\n');
}

function shutdown(): void {
  runner.stop();
  store.close();
  setTimeout(() => process.exit(0), 100);
}

await runner.start();
writeFileSync(join(dataDir, 'control.json'), JSON.stringify({ port: runner.serverPort, token }));
say(`work-loop host on 127.0.0.1:${runner.serverPort}, data in ${dataDir}`);
createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim()) console.log(command(line.trim()));
});
process.on('SIGINT', shutdown);
