// One job: its steps, what it waits on, the handover files and findings, the message box, opening its session or
// folder, and Cancel.

import { useEffect, useState } from 'react';
import { type Job, hostName, isApprovedAnswer, ranWithoutAsking } from '../../core/job.js';
import { extrasOf } from '../../core/multirepo.js';
import { answeredLine, askMeThese, decidedOf } from '../../core/questions.js';
import { displaySummary, itemTitle } from '../../core/title.js';
import { claudeLine } from '../about.js';
import { servesLine } from '../goals.js';
import { oversizeLine } from '../../core/jobshape.js';
import type { JobDetails } from '../api.js';
import type { StepRun } from '../../store/store.js';
import { type StepState, deployStatus, formatDuration, hardViewOf, heldRestartOf, leanViewOf, openingPr, outcomeLine, overrideLines, repoName, riskViewOf, stepRunLine, stepsOf, waitItems } from '../board.js';
import { CancelButton } from './CancelButton.js';
import { JobCost } from './CostScreen.js';
import { JobId } from './JobId.js';
import { PrLine } from './PrLine.js';
import { RestartHeld } from './RestartHeld.js';
import { TriagePanel } from './TriagePanel.js';
import { DeploySteps, WaitPanel } from './WaitPanel.js';
import type { KnownRepo } from '../request.js';
import { useApi } from './apiContext.js';

const STATE_LABEL: Record<StepState, string> = { done: 'Done', running: 'Running', waiting: 'Waiting on you', stopped: 'Stopped', later: 'Not yet' };

/** What the job screen knows of the other jobs: a held restart lists their running steps, each opening its job. */
export interface Others {
  jobs: Job[];
  /** The live jobs' step runs (`AppState.banner.runs`). */
  runs: StepRun[];
  now: number;
  open?: (jobId: string) => void;
}

export function JobScreen({
  job,
  repos,
  version,
  back,
  others,
  serves,
}: {
  job: Job;
  repos: KnownRepo[];
  version: number;
  back: () => void;
  /** Missing in hosts that don't pass it: a held restart then lists no steps. */
  others?: Others;
  /** The names of the goals this job's planned job serves (`AppState.goals.serves`), best rank first; none or missing says nothing. */
  serves?: string[];
}) {
  const api = useApi();
  const [details, setDetails] = useState<JobDetails | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [showFile, setShowFile] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void api.details(job.id).then((d) => live && setDetails(d));
    return () => {
      live = false;
    };
  }, [job.id, version]);

  // Once the job has ended, the Ended line says it all: drop what Cancel or a button said before.
  const ended = job.closed !== null;
  useEffect(() => {
    if (ended) setOpened(null);
  }, [ended]);
  // Only while the job's worktree is there is there a session or a folder to open.
  const hasFolder = !ended && job.cleared === null && Boolean(details?.worktree);

  const runs = details?.runs ?? [];
  const steps = stepsOf(job, runs);
  const totalMs = steps.reduce((s, x) => s + x.ms, 0);
  const totalCost = steps.reduce((s, x) => s + x.costUsd, 0);
  const findings = details?.handover.find((h) => h.file === 'findings.md');
  // The result an Answer or a Hand off is: shown in full, not only among the handover files.
  const result = details?.handover.find((h) => h.file === (job.outcome?.kind === 'handoff' ? 'handoff.md' : 'finding.md'));
  const outcome = outcomeLine(job);
  const overrides = overrideLines(job);
  const oversize = oversizeLine(job);

  return (
    <main className="page">
      <header className="job-head">
        <button type="button" className="link" onClick={back}>
          ← My agents
        </button>
        <div className="grow">
          <h1>{itemTitle(job)}</h1>
          {displaySummary(job) && <p className="muted job-summary">{displaySummary(job)}</p>}
          {servesLine(serves) && <p className="muted job-serves">{servesLine(serves)}</p>}
          <JobId id={job.id} />
          <p className="meta">
            {job.kind === 'plan-phase'
              ? `Planning · plans ${job.planning?.project ?? 'a project'} from ${job.planning?.brief ?? 'its brief'} · changes no repo`
              : job.kind === 'triage'
                ? `Triage · ${job.ticketKey ?? 'one ticket'} · no repo, changes no code, sends nothing`
                : `${job.kind === 'ticket' ? 'Ticket job' : job.kind === 'investigate' ? 'Investigation' : 'Build job'} · repo ${repoName(job.repoPath) || 'not known yet'} · base ${job.baseBranch}`}{' '}
            · started{' '}
            {new Date(job.createdAt).toLocaleString()} · {formatDuration(totalMs)} in sessions · about ${totalCost.toFixed(2)} at list price
            {job.project ? ` · project ${job.project.project}, planned job ${job.project.plannedId}` : ''}
          </p>
        </div>
        {hasFolder && (
          <>
            <button type="button" onClick={() => void api.openSession(job.id).then(setOpened)}>
              Open session in terminal
            </button>
            <button type="button" onClick={() => void api.openFolder(job.id).then(setOpened)}>
              Open folder in VS Code
            </button>
          </>
        )}
        <HardSwitch job={job} said={setOpened} />
        <LeanLine job={job} />
        <RiskLine job={job} />
        {job.stage !== 'done' && <CancelButton job={job} done={setOpened} />}
      </header>
      {opened && <p className="notice">{opened}</p>}
      {job.closed && (
        <p className="notice">
          Ended: {job.closed.reason}. {details?.worktree ? 'Removing its worktrees…' : 'Its worktrees are removed; the record stays.'}
        </p>
      )}
      {outcome && <p className="notice outcome">{outcome}</p>}
      {overrides.map((line, i) => (
        <p key={i} className="notice">
          {line}
        </p>
      ))}
      {oversize && <p className="notice job-oversize">{oversize}</p>}
      {job.cleared && (
        <p className="notice">
          Cleared from the board{job.cleared.auto ? ' automatically, after 7 days in Done,' : ''} on {new Date(job.cleared.at).toLocaleString()}.{' '}
          {details?.worktree ? 'Removing its worktrees…' : 'Its worktrees are removed; the record stays.'}
        </p>
      )}
      {details && (
        <p className="meta">{claudeLine(details.claude)}</p>
      )}
      {details?.friction && <p className="meta">{details.friction}</p>}

      <div className="job-body">
        <section aria-labelledby="steps-h" className="steps">
          <h2 id="steps-h">Steps: one card, several short sessions</h2>
          <ol>
            {steps.map((s) => (
              <li key={s.step} className={`step ${s.state}`}>
                <span className="step-mark" aria-label={STATE_LABEL[s.state]} />
                <span className="step-name">{s.name}</span>
                <span className="pill">{s.session}</span>
                <span className="grow" />
                <span className="step-state">{STATE_LABEL[s.state]}</span>
                <span className="step-time" title={s.modelUsed ? `claude ran it on ${s.modelUsed}` : undefined}>
                  {stepRunLine(s)}
                </span>
              </li>
            ))}
          </ol>
          {details && details.runs.length > 0 && <JobCost job={job} runs={details.runs} />}
          {job.prUrl && <PrLine job={job} />}

          <DeploySection job={job} others={others ?? { jobs: [job], runs: [], now: Date.now() }} />

          {(details?.approvals.length ?? 0) > 0 && (
            <>
              <h2>Approvals</h2>
              <ul className="activity">
                {details?.approvals.map((a) => (
                  <li key={a.id}>
                    <time>{new Date(a.askedAt).toLocaleTimeString()}</time>{' '}
                    {ranWithoutAsking(a.answer) !== null
                      ? `${a.step}: Ran without asking: ${a.summary}, because ${ranWithoutAsking(a.answer)}`
                      : `${a.step}: ${a.summary} · ${a.answer ?? 'no answer'}`}
                  </li>
                ))}
              </ul>
            </>
          )}

          {job.jiraWrites.length > 0 && (
            <>
              <h2>Jira</h2>
              <ul className="activity">
                {job.jiraWrites.map((w) => (
                  <li key={w.id}>
                    {w.title} · {w.state}
                    {w.result ? `: ${w.result}` : ''}
                  </li>
                ))}
              </ul>
            </>
          )}

          <h2>Activity</h2>
          <ul className="activity">
            {(details?.activity ?? []).slice(-15).map((a, i) => (
              <li key={i}>
                <time>{new Date(a.at).toLocaleTimeString()}</time> {a.text}
              </li>
            ))}
            {details?.activity.length === 0 && <li className="muted">Nothing yet since the app started.</li>}
          </ul>
        </section>

        <aside className="side">
          <section aria-labelledby="request-h" className="panel">
            <h2 id="request-h">Request</h2>
            <p className="request">{job.request}</p>
          </section>

          {waitItems(job).map((item) => (
            <WaitPanel
              key={item.kind === 'approval' ? item.approval.id : item.kind}
              job={job}
              item={item}
              repos={repos}
              onOpen={() => setShowFile('plan.md')}
            />
          ))}
          {/* Not waits on Nick: the app is at work, so they aren't in waitItems. */}
          {openingPr(job) && (
            <section className="wait">
              <h3>Opening the PR…</h3>
              <p>The app is pushing the branch and opening the PR. Its link shows on this screen once it's open.</p>
            </section>
          )}
          {job.waiting?.kind === 'approve-phase' && job.waiting.state === 'adding' && (
            <section className="wait">
              <h3>Adding the phase…</h3>
              <p>Adding the approved phase to {job.planning?.project ?? 'the project'}'s file. The job is done once it's there.</p>
            </section>
          )}
          {job.waiting?.kind === 'create-remote' && job.waiting.state === 'creating' && (
            <section className="wait">
              <h3>Creating the remote…</h3>
              <p>
                Making {job.waiting.owner}/{job.waiting.name} on {hostName(job.waiting.host)} and pushing main. The job starts once it's there.
              </p>
            </section>
          )}

          <MessageBox job={job} />

          {/* What Nick decided on the finding's questions, kept with the finding; Ask me these brings back any still open. */}
          <Decisions job={job} findingText={details?.handover.find((h) => h.file === 'finding.md')?.text ?? null} />

          <TriagePanel job={job} />

          {job.outcome && result && (
            <section className="panel finding">
              <h2>{job.outcome.kind === 'handoff' ? 'Hand off: for proper dev' : 'Finding'}</h2>
              <pre>{result.text}</pre>
            </section>
          )}

          {findings && (
            <section className="panel findings">
              <h2>Independent review: findings</h2>
              <pre>{findings.text}</pre>
            </section>
          )}

          {!ended && (
            <section className="panel">
              <h2>Handover files</h2>
              {details?.worktree ? <p className="meta">In {details.worktree}\.work-loop</p> : <p className="meta">No worktree yet.</p>}
              {(details?.handover ?? []).map((h) => (
                <details key={h.file} open={showFile === h.file} onToggle={(e) => e.currentTarget.open && setShowFile(h.file)}>
                  <summary>{h.file}</summary>
                  <pre>{h.text}</pre>
                </details>
              ))}
            </section>
          )}
        </aside>
      </div>
    </main>
  );
}

/**
 * The questions the job's finding asked Nick and what he answered, and Ask me these: for an answer that was never approved
 * (he left it with Not now, or it ended before questions were asked: D41) it raises the card again from the stored finding. The
 * press sends only itself; the app reads the finding and runs no step, so it costs nothing.
 */
function Decisions({ job, findingText }: { job: Job; findingText: string | null }) {
  const api = useApi();
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const decided = decidedOf(job.questions ?? []);
  const again = askMeThese(job, findingText);
  if (decided.length === 0 && !again) return null;
  return (
    <section className="panel finding-decisions">
      <h2>{isApprovedAnswer(job) ? 'Answered and approved' : 'Questions in the finding'}</h2>
      {decided.length > 0 && (
        <>
          <p className="meta">{answeredLine(job.questions ?? [])}</p>
          <ol>
            {decided.map((d, i) => (
              <li key={i}>
                {d.question} <strong>{d.answer}</strong>
                {d.taken ? <span className="muted small"> (recommendation taken)</span> : null}
              </li>
            ))}
          </ol>
        </>
      )}
      {again && (
        <div className="actions">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setSaid(null);
              void api.answer(job.id, { type: 'AskQuestions' }).then((why) => {
                setBusy(false);
                setSaid(why);
              });
            }}
          >
            Ask me these
          </button>
        </div>
      )}
      {said && <p className="error small">{said}</p>}
    </section>
  );
}

/**
 * The deploy after the merge: one line per recipe step with its result, what it is doing or waiting for (a held
 * restart's running steps, with Restart now and Not now), Deploy now after Not now or a failure, and the log. The card
 * itself (Yes / Not now, Deploy now after a failure) is the wait panel beside it.
 */
function DeploySection({ job, others }: { job: Job; others: Others }) {
  const api = useApi();
  const [said, setSaid] = useState<string | null>(null);
  const status = deployStatus(job);
  const d = job.deploy ?? null;
  // A job across repos has a deploy per repo (MR8): each extra's own is listed under its name after the primary's.
  const extraDeploys = extrasOf(job).flatMap((x) => (x.pr?.deploy ? [{ name: x.name, deploy: x.pr.deploy }] : []));
  if ((status === null || d === null) && extraDeploys.length === 0) return null;
  const held = heldRestartOf(job, others.jobs, others.runs, others.now);
  return (
    <>
      <h2>Deploy</h2>
      {status !== null && <p>{status}</p>}
      {held && <RestartHeld job={job} held={held} {...(others.open ? { open: others.open } : {})} />}
      {d !== null && <DeploySteps deploy={d} />}
      {extraDeploys.map((x) => (
        <div key={x.name}>
          <p>
            <strong>{x.name}:</strong> {deployStatus({ ...job, deploy: x.deploy })}
          </p>
          <DeploySteps deploy={x.deploy} />
        </div>
      ))}
      <div className="actions">
        {d !== null && (d.state === 'not-now' || d.state === 'failed') && job.cleared === null && (
          <button type="button" className="primary" onClick={() => void api.answer(job.id, { type: 'DeployAnswered', choice: 'yes' }).then(setSaid)}>
            Deploy now
          </button>
        )}
        {d?.log && (
          <button type="button" onClick={() => void api.openDeployLog(job.id).then(setSaid)}>
            Open log
          </button>
        )}
      </div>
      {said && <p className="error">{said}</p>}
    </>
  );
}

function MessageBox({ job }: { job: Job }) {
  const api = useApi();
  const [text, setText] = useState('');
  const [result, setResult] = useState<string | null>(null);
  const canSend = job.running && job.step !== 'open-pr' && job.step !== 'check-pr' && job.step !== 'leave-update';

  const send = async (): Promise<void> => {
    const why = await api.tell(job.id, text);
    setResult(why ?? 'Sent. It joins the step after the tool that is running now.');
    if (!why) setText('');
  };

  return (
    <form
      className="panel"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <label className="field">
        <span>Tell this job something</span>
        <span className="row">
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            disabled={!canSend}
            placeholder={canSend ? 'e.g. look at the import service instead' : 'No step is running. Answer above, or wait for the next step.'}
          />
          <button type="submit" className="primary" disabled={!canSend || !text.trim()}>
            Send
          </button>
        </span>
      </label>
      {result && <p className="meta">{result}</p>}
    </form>
  );
}

/** The risk tier's one line with why: the decided tier and the file that made it normal, or what the plan expects until it is decided. */
function RiskLine({ job }: { job: Job }) {
  const view = riskViewOf(job);
  return view === null ? null : <span className={`muted small risk-line risk-${view.tier ?? 'expected'}`}>{view.line}</span>;
}

/** The lean lane's one line (D58): what the job skipped, or why a job marked lean is not. */
function LeanLine({ job }: { job: Job }) {
  const view = leanViewOf(job);
  return view === null ? null : <span className="muted small lean-line">{view.line}</span>;
}

/** Hard: build and fix on Opus, high. Set while no step runs; greyed with why otherwise. */
function HardSwitch({ job, said }: { job: Job; said: (text: string | null) => void }) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const view = hardViewOf(job);
  if (view === null) return null;
  return (
    <label className="hard-switch" title={view.why ?? 'Build and fix run on Opus, high, whatever Options says for them'}>
      <input
        type="checkbox"
        checked={view.on}
        disabled={busy || view.why !== null}
        onChange={(e) => {
          setBusy(true);
          void api.answer(job.id, { type: 'SetHard', hard: e.target.checked }).then((why) => {
            setBusy(false);
            said(why);
          });
        }}
      />{' '}
      Hard{view.why && view.why !== 'the job has ended' ? <span className="muted small"> ({view.why})</span> : null}
    </label>
  );
}
