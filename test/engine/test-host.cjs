// A small host for the built engine, with no Electron and no ARIADNE source: CommonJS on plain node, as NEURO's backend
// is. It supplies only the ports (a data folder, a repo list, the claude command, notify, onWait and an approver), runs
// one job to its end, answering what it is asked through the engine, and prints what happened as one JSON line.
//
//   node test-host.cjs <package> <data> <repo> <fake-claude> <fake-state> <fake-script-json>

'use strict';

const [pkg, dataDir, repo, fake, fakeState, script] = process.argv.slice(2);
const { createEngine, hostRepos, exec } = require(pkg);

const report = { notes: [], waits: [], approverAsked: [], refused: [] };

// Real git against the scratch repo's local origin, which is called a GitHub remote, so open-pr runs; gh is faked.
async function hostExec(file, args, opts) {
  if (file === 'git' && args.join(' ') === 'remote get-url origin') return { code: 0, stdout: 'https://github.com/example/scratch.git\n', stderr: '' };
  if (file === 'gh' && args[0] === 'pr' && args[1] === 'create') return { code: 0, stdout: 'https://github.com/example/scratch/pull/1\n', stderr: '' };
  if (file === 'gh') return { code: 0, stdout: '[]', stderr: '' };
  return exec(file, args, opts);
}

let merged = false;
const engine = createEngine({
  dataDir,
  claude: { file: process.execPath, args: [fake] },
  repos: hostRepos({ [repo]: { name: 'scratch', trunk: 'main', protectTrunk: false, askOnStartup: false, deployAfterMerge: 'off' } }),
  exec: hostExec,
  env: { ...process.env, FAKE_STATE: fakeState, FAKE_SCRIPT: script },
  notify: (_jobId, text) => report.notes.push(text),
  // The host's trust model: it wants every prompt in front of Nick, so the card shows.
  approver: (ask) => {
    report.approverAsked.push(ask.summary);
    return { decision: 'ask', why: 'the test host asks' };
  },
  onWait: (job, wait) => {
    report.waits.push(wait.kind === 'question' ? { kind: 'question', text: wait.text } : wait.kind === 'approval' ? { kind: 'approval', summary: wait.approval.summary } : { kind: wait.wait.kind });
    let refused = null;
    if (wait.kind === 'question') refused = engine.answer(job.id, 'greet.txt');
    else if (wait.kind === 'approval') refused = engine.approve(wait.approval.id, true);
    else if (wait.wait.kind === 'approve-plan') refused = engine.runner.dispatch(job.id, { type: 'PlanApproved' });
    else if (wait.wait.kind === 'open-pr') refused = engine.runner.dispatch(job.id, { type: 'OpenPrApproved' });
    if (refused !== null) report.refused.push(refused);
  },
  onChange: (job) => {
    // The PR is open with nothing on the job: the host says it is merged (NEURO's PR watch would), and it is Done.
    if (!merged && job.stage === 'pr' && job.prUrl !== null && job.step === null && !job.running) {
      merged = true;
      setImmediate(() => {
        const refused = engine.runner.dispatch(job.id, { type: 'PrMerged', sha: 'a'.repeat(40) });
        if (refused !== null) report.refused.push(refused);
      });
    }
    if (job.stage === 'done') setImmediate(() => finish(job.id));
  },
});

let finished = false;
function finish(jobId) {
  if (finished) return;
  finished = true;
  const out = { ...report, job: engine.job(jobId), workspace: engine.store.getWorkspace(jobId), assets: engine.assets };
  engine.stop();
  process.stdout.write(`${JSON.stringify(out)}\n`);
  setTimeout(() => process.exit(0), 100);
}

setTimeout(() => {
  process.stderr.write(`the job didn't end in time: ${JSON.stringify(engine.jobs())}\n`);
  process.exit(2);
}, 90_000).unref();

engine
  .start()
  .then(() => engine.add({ id: 'job-host', request: 'Add a greeting', kind: 'build', repoPath: repo }))
  .catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
    process.exit(1);
  });
