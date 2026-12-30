// One thing a job waits on Nick for, with what he can answer. The same panel sits in the Waiting on you strip and
// on the job screen, and answers through the same runner calls the dev host used.

import { useState } from 'react';
import { budgetLine, continueLabel, limitWords } from '../../core/budget.js';
import { API_EQUIVALENT } from '../../core/cost.js';
import { dataCardOf } from '../../core/datacard.js';
import { type DataRequestWait, type Deploy, type Job, type PendingApproval, type Verdict, createRemoteQuestion, deployQuestion, hostName, mirrorLine, mirrorRetryable } from '../../core/job.js';
import { FIX_AGAIN_LINE, OPEN_ANYWAY_LINE, clearedLine, findingsViewOf, stillOpenLine } from '../../core/findings.js';
import type { Answer } from '../api.js';
import { FORCE_RESTART_LABEL, RETRY_ON_OPUS_LINE, type StripItem, TFS_PUSHED_LINE, deployFailedLine, diagnosisViewOf, forceRestartQuestion, planCardLines, prLinkLabel, sizeCardOf, waitLabel } from '../board.js';
import type { KnownRepo } from '../request.js';
import { CancelButton } from './CancelButton.js';
import { GitLoginTerminal } from './GitLoginTerminal.js';
import { JiraWritePanel } from './JiraWritePanel.js';
import { MergeControl } from './MergeControl.js';
import { RepoFound } from './RepoFound.js';
import { TriageRepo } from './TriageRepo.js';
import { RestartHeld } from './RestartHeld.js';
import { SignInButton } from './Setup.js';
import { useApi } from './apiContext.js';

/** `onDismiss`: takes a "PR opened" panel away (Waiting on you only). `openJob`: opens another job's screen (a held restart's steps). */
export function WaitPanel({
  job,
  item,
  repos,
  onOpen,
  onDismiss,
  openJob,
}: {
  job: Job;
  item: StripItem;
  repos: KnownRepo[];
  onOpen?: () => void;
  onDismiss?: () => void;
  openJob?: (jobId: string) => void;
}) {
  const api = useApi();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The deploy card's Force restart now, asked in place: nothing is sent until its Yes.
  const [forcing, setForcing] = useState(false);
  // The failed deployedSha card's Realign, asked in place: nothing is sent until its Yes.
  const [realigning, setRealigning] = useState(false);

  const act = async (call: () => Promise<string | null>): Promise<void> => {
    setBusy(true);
    setError(null);
    const why = await call();
    setBusy(false);
    if (why) setError(why);
    else setText('');
  };
  const answer = (a: Answer) => act(() => api.answer(job.id, a));
  const button = (label: string, onClick: () => void, primary = false, disabled = false) => (
    <button type="button" className={primary ? 'primary' : ''} disabled={busy || disabled} onClick={onClick}>
      {label}
    </button>
  );

  let body: React.ReactNode;
  switch (item.kind) {
    case 'approval':
      body = (
        <>
          <ApprovalCard approval={item.approval} />
          <div className="actions">
            {button('Yes', () => act(() => api.approve(item.approval.id, true)), true)}
            {button('No', () => act(() => api.approve(item.approval.id, false)))}
          </div>
        </>
      );
      break;
    case 'question':
      body = (
        <>
          <pre className="quote">{item.text}</pre>
          <label className="field">
            <span>Your answer</span>
            <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <div className="actions">{button('Answer', () => answer({ type: 'QuestionAnswered', answer: text }), true, !text.trim())}</div>
        </>
      );
      break;
    case 'finding-questions':
      // One question at a time, with the step's recommended answer. Only this click answers it: the step never does, and the
      // window sends no name (the app says who). The last answer ends the job answered and approved.
      body = (
        <>
          <p className="ask">
            <strong>
              Question {item.position} of {item.total}
            </strong>
          </p>
          <pre className="quote finding-question">{item.question}</pre>
          {item.recommended !== null && (
            <>
              <p className="muted small">Recommended answer</p>
              <pre className="quote finding-recommended">{item.recommended}</pre>
            </>
          )}
          {item.decided.length > 0 && (
            <details className="finding-decided">
              <summary>Decided so far ({item.decided.length})</summary>
              <ol>
                {item.decided.map((d, i) => (
                  <li key={i}>
                    {d.question} <strong>{d.answer}</strong>
                    {d.taken ? <span className="muted small"> (recommendation taken)</span> : null}
                  </li>
                ))}
              </ol>
            </details>
          )}
          <label className="field">
            <span>Or answer differently</span>
            <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <div className="actions">
            {button('Take the recommendation', () => answer({ type: 'FindingQuestionAnswered', choice: 'take', by: '' }), true, item.recommended === null || text.trim() !== '')}
            {button('Answer differently', () => answer({ type: 'FindingQuestionAnswered', choice: 'answer', text, by: '' }), false, !text.trim())}
            {button('Not now', () => answer({ type: 'FindingQuestionsLater' }))}
          </div>
          <p className="muted small">
            The job is done, answered and approved, once every question has your answer. Not now keeps what you have answered; Ask me these on the job screen brings the rest back.
          </p>
        </>
      );
      break;
    case 'approve-plan':
      body = (
        <>
          <p>The plan is written. Nothing is built until you approve it.</p>
          {planCardLines(job).map((line, i) => (
            <p key={i} className="plan-line">
              {line}
            </p>
          ))}
          {onOpen && button('Read the plan', onOpen)}
          <label className="field">
            <span>Or send it back with what to change</span>
            <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <div className="actions">
            {button('Approve the plan', () => answer({ type: 'PlanApproved' }), true)}
            {button('Send it back', () => answer({ type: 'PlanRejected', feedback: text }), false, !text.trim())}
          </div>
        </>
      );
      break;
    case 'size-limit': {
      // One card at understand, plan and build or fix. Hand off to proper dev is the default and comes first; Carry on is
      // the engineer's call, recorded on the job. Neither changes the model: the agent carries on as it was.
      const card = sizeCardOf(job, item);
      const carries =
        item.after === 'understand'
          ? 'understand runs again to write the brief, then the normal steps follow'
          : item.after === 'plan'
            ? 'the job goes on to approve the plan'
            : item.after === 'build'
              ? 'the job goes on to the independent review'
              : 'the job goes on to the re-check';
      body = (
        <>
          <p className="ask">
            <strong>{card.heading}</strong>
          </p>
          <ul className="breaches">
            {card.why.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
          <p className="muted small">{card.basis}</p>
          <p>
            <strong>Done so far:</strong>
          </p>
          <ul className="done-so-far">
            {card.done.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
          <p>
            <strong>Hand off to proper dev:</strong> handoff.md is kept and the job ends as handed off. Any work stays on its branch. Nothing is thrown away.
          </p>
          <p>
            <strong>Carry on:</strong> the agent carries on through the job's normal steps, on the same model and effort: {carries}. Your choice is recorded on the job.
          </p>
          <div className="actions">
            {button('Hand off to proper dev', () => answer({ type: 'SizeHandOff' }), true)}
            {button('Carry on', () => answer({ type: 'SizeCarryOn', by: '' }))}
          </div>
        </>
      );
      break;
    }
    case 'budget': {
      // A budget limit paused the job before its next step: nothing was killed and nothing is lost. Continue raises exactly
      // that limit by the stated amount and starts the held step as it would have started; Stop ends the job as Cancel does.
      const money = item.limit === 'cost' || item.limit === 'stepCost';
      const resumes = item.held.session.mode === 'resume' ? 'resumes its own session' : 'starts as it would have';
      body = (
        <>
          <p className="ask">
            <strong>{budgetLine(item)}.</strong> The next step ({item.held.step}) has not started, and nothing is lost.
          </p>
          {money && <p className="muted small">{API_EQUIVALENT}.</p>}
          <p>
            <strong>Done so far:</strong>
          </p>
          <pre className="quote budget-handoff">{item.handoff}</pre>
          <p>
            <strong>Continue:</strong> raises this limit by {limitWords(item.limit, item.raiseBy)}, and {item.held.step} {resumes}.
          </p>
          <p>
            <strong>Stop:</strong> ends the job. Its record stays, and its worktree is removed.
          </p>
          <div className="actions">
            {button(continueLabel(item), () => answer({ type: 'BudgetContinue' }), true)}
            {button('Stop', () => answer({ type: 'BudgetStop' }))}
          </div>
        </>
      );
      break;
    }
    case 'data-request':
      // Only a person runs the SQL; the pasted rows go to the step, masked, and who ran it is recorded by the app.
      body = <DataCard item={item} busy={busy} onRan={(result) => answer({ type: 'DataRan', result, by: '' })} />;
      break;
    case 'open-pr':
      body = (
        <>
          <p>The independent review passed. The app pushes the branch and opens the PR.</p>
          <div className="actions">{button('Open the PR', () => answer({ type: 'OpenPrApproved' }), true)}</div>
        </>
      );
      break;
    // Not waits on Nick: the block stays where he clicked while the app works, then shows the link for a while.
    case 'opening-pr':
      body = <p>The app is pushing the branch and opening the PR. Its link shows here once it's open.</p>;
      break;
    case 'pr-opened':
      body = (
        <>
          {prLinkLabel(item.prUrl) !== 'PR:' && <p>{TFS_PUSHED_LINE}</p>}
          <p className="pr-line">
            <span>{prLinkLabel(item.prUrl)}</span>
            <button type="button" className="link pr-link" onClick={() => void api.openPr(item.prUrl)}>
              {item.prUrl}
            </button>
          </p>
          <MergeControl job={job} bringUpToDate />
          {onDismiss && <div className="actions">{button('Dismiss', onDismiss)}</div>}
        </>
      );
      break;
    // Not a wait on Nick either: the restart waits on other jobs' steps. Restart now from 15 minutes on.
    case 'restart-held':
      body = <RestartHeld job={job} held={item.held} {...(openJob ? { open: openJob } : {})} />;
      break;
    case 'findings-remain':
      body = (
        <>
          <p className="ask">
            <strong>{stillOpenLine(item.openFindings)}.</strong>
          </p>
          <FindingsList text={item.findingsText} />
          <div className="actions">
            {button('Fix again', () => answer({ type: 'FindingsDecision', choice: 'fix-again' }), true)}
            {button('Open the PR anyway', () => answer({ type: 'FindingsDecision', choice: 'open-pr-anyway' }))}
          </div>
          <p className="muted small">{FIX_AGAIN_LINE}</p>
          <p className="muted small">{OPEN_ANYWAY_LINE}</p>
        </>
      );
      break;
    case 'pr-found':
      body = (
        <>
          <p>{item.prUrl ? `A PR is already open: ${item.prUrl}` : 'The branch is already pushed, with no PR yet.'}</p>
          <div className="actions">
            {button('Carry on with it', () => answer({ type: 'PrFoundDecision', choice: 'carry-on' }), true)}
            {button('Start the PR step again', () => answer({ type: 'PrFoundDecision', choice: 'start-again' }))}
          </div>
        </>
      );
      break;
    case 'claim-first':
      body = <p>The build is ready. It starts once the claim's Jira writes below are made or skipped, so colleagues see the ticket picked up first.</p>;
      break;
    case 'repo-found':
      body = <RepoFound job={job} repo={item.repo} why={item.why} repos={repos} />;
      break;
    case 'triage-repo':
      body = <TriageRepo job={job} candidates={item.candidates} why={item.why} repos={repos} />;
      break;
    case 'create-remote': {
      // Only asking or failed reach here: while the app makes the remote, nothing waits on Nick (waitsOnYou).
      const where = hostName(item.host);
      const failed = item.state === 'failed';
      body = (
        <>
          <p className="ask">
            <strong>{createRemoteQuestion(item)}</strong>
          </p>
          <p className="muted small">
            The repo is made on this laptop, with one commit on main, in {job.repoPath}.{' '}
            {failed ? `It may already be on ${where} from the try that failed: check there.` : `Nothing is on ${where} yet.`}
          </p>
          <p>
            <strong>Yes:</strong> the app makes the repo on {where}
            {failed ? ' (skipping it if the last try added it as origin)' : ''}, pushes main, adds it to your repos as a {item.repoKind} repo, opens it
            once in a terminal tab for folder trust, then starts the job.
          </p>
          <p>
            <strong>No:</strong> the repo stays on this laptop as it is, the app makes nothing more on {where}, and the job ends.
            {failed ? ` Anything the last try made on ${where} stays there for you to delete.` : ''}
          </p>
          {failed && <pre className="quote">The last try failed: {item.error}</pre>}
          <div className="actions">
            {button(failed ? 'Yes, try again' : 'Yes, create and push', () => answer({ type: 'CreateRemoteAnswered', yes: true }), true)}
            {button('No, keep it local', () => answer({ type: 'CreateRemoteAnswered', yes: false }))}
          </div>
        </>
      );
      break;
    }
    case 'approve-phase': {
      // The plan gate's two answers. Only asking or failed reach here: while the app adds the phase, nothing waits on Nick.
      const project = job.planning?.project ?? 'the project';
      body = (
        <>
          <p>
            The phase plan is written: its jobs, each with its repo, what it depends on, its done-when and any questions. Nothing is added to{' '}
            {project} until you approve it.
          </p>
          {item.state === 'failed' && <pre className="quote">Adding it failed: {item.error}</pre>}
          {onOpen && button('Read the plan', onOpen)}
          <label className="field">
            <span>Or send it back with what to change</span>
            <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <div className="actions">
            {button(item.state === 'failed' ? 'Approve: try again' : 'Approve the plan', () => answer({ type: 'PlanApproved' }), true)}
            {button('Send it back', () => answer({ type: 'PlanRejected', feedback: text }), false, !text.trim())}
          </div>
        </>
      );
      break;
    }
    case 'stopped':
      body = (
        <>
          <pre className="quote">{item.reason}</pre>
          {item.retryOnOpus ? <p className="muted">{RETRY_ON_OPUS_LINE}</p> : null}
          <div className="actions">
            {button('Resume', () => answer({ type: 'Resume' }), true)}
            <GitLoginTerminal reason={item.reason} path={job.repoPath} />
            {item.retryOnOpus ? button('Retry on Opus', () => answer({ type: 'RetryOnOpus' })) : null}
            <CancelButton job={job} done={(said, cancelled) => setError(cancelled ? null : said)} />
          </div>
        </>
      );
      break;
    case 'jira-write':
      // Keyed by the write and its state, so a retry or the next write starts from its own draft.
      body = <JiraWritePanel key={`${item.write.id}:${item.write.state}`} job={job} write={item.write} />;
      break;
    case 'sign-in': {
      // In place of the stop or the failed Jira write it explains: the job carries on by itself once the tool reports
      // it is signed in. The answers by hand stay, under the button.
      const on = item.on;
      body = (
        <>
          <p>
            {on.kind === 'stopped'
              ? `The step stopped because ${item.hold.tool} ${item.hold.missing ? "isn't installed" : 'is signed out'}. Once it is ${item.hold.missing ? 'installed and signed in' : 'signed in again'}, the step carries on by itself.`
              : `${on.write.title} failed because twg ${item.hold.missing ? "isn't installed" : 'is signed out'}. ${on.write.kind === 'read' ? 'Once twg is signed in again, the read runs again by itself.' : 'Once twg is signed in again, the write comes back here for you to approve again: nothing is written to Jira without that.'}`}
          </p>
          <div className="actions">
            <SignInButton hold={item.hold} />
          </div>
          <details>
            <summary>Details</summary>
            <pre className="quote">{on.kind === 'stopped' ? on.reason : (on.write.result ?? '')}</pre>
            <div className="actions">
              {on.kind === 'stopped' ? (
                <>
                  {button('Resume anyway', () => answer({ type: 'Resume' }))}
                  <CancelButton job={job} done={(said, cancelled) => setError(cancelled ? null : said)} />
                </>
              ) : (
                button('Skip this write', () => answer({ type: 'JiraWriteSkipped', id: on.write.id }))
              )}
            </div>
          </details>
        </>
      );
      break;
    }
    case 'mirror': {
      const issue = item.issue;
      body = (
        <>
          <p className="ask">
            <strong>{mirrorLine(issue)}</strong>
          </p>
          {issue.kind === 'diverged' ? (
            <p>{issue.why}.</p>
          ) : (
            <>
              <pre className="quote">{issue.why}</pre>
              <p>
                <strong>Retry:</strong> pushes {issue.kind === 'push' ? 'the job\'s branch' : 'the merged trunk'} to {issue.remote} again. It is never forced.
              </p>
            </>
          )}
          <p>
            <strong>Dismiss:</strong> takes this card away and pushes nothing. The job itself carries on: the PR is what matters.
          </p>
          <div className="actions">
            {mirrorRetryable(issue) && button('Retry', () => answer({ type: 'MirrorRetry', remote: issue.remote, kind: issue.kind }), true)}
            {button('Dismiss', () => answer({ type: 'MirrorDismiss', remote: issue.remote, kind: issue.kind }))}
          </div>
        </>
      );
      break;
    }
    case 'partial': {
      body = (
        <>
          <p className="ask">
            <strong className="error">{item.line}</strong>
          </p>
          <p>
            {item.merged ? 'The PR is merged' : 'The PR can still merge (the work that is there is good), and then the job lands as Partial'}, but the job did not deliver
            everything its Done-when asked for. What depends on it waits until you decide.
          </p>
          <ul className="breaches">
            {item.unmet.map((u) => (
              <li key={u}>{u}</li>
            ))}
          </ul>
          {item.unverified.length > 0 && (
            <>
              <p>
                <strong>Unverified:</strong> the report says these are met, but its evidence doesn't check out against the PR's diff.
              </p>
              <ul className="breaches">
                {item.unverified.map((u) => (
                  <li key={u}>{u}</li>
                ))}
              </ul>
            </>
          )}
          <p>
            <strong>Add follow-up:</strong> adds one planned item in this project for what is left, depending on this job. <strong>Accept as complete:</strong> takes what was delivered as
            the whole, and records that you did.
          </p>
          <div className="actions">
            {button('Add follow-up', () => answer({ type: 'AddFollowUp' }), true, !item.followUp)}
            {button('Accept as complete', () => answer({ type: 'PartialAccepted', by: '' }))}
          </div>
          {!item.followUp && <p className="muted small">This job is in no project, so there is nowhere to add a follow-up.</p>}
        </>
      );
      break;
    }
    case 'chain-stopped': {
      body = (
        <>
          <p className="ask">
            <strong>{item.line}</strong>
          </p>
          {item.jira !== null && <p className="muted small">{item.jira}</p>}
          <p className="muted small">{item.help}</p>
          <div className="actions">{button(`Retry from ${item.repo}`, () => answer({ type: 'MergeAll', primary: '', order: [] }), true)}</div>
        </>
      );
      break;
    }
    case 'deploy': {
      // Only asking or failed reach here: while the recipe runs, nothing waits on Nick (waitsOnYou).
      const d = item.deploy;
      // A job across repos answers each repo's own deploy: the repo's name rides on the event (D41, MR8).
      const on = item.repo !== undefined ? { extra: item.repo } : {};
      const failed = d.state === 'failed';
      const diag = failed ? diagnosisViewOf(d, job.repoPath) : null;
      body = (
        <>
          <p className="ask">
            <strong>{failed ? deployFailedLine(d) : deployQuestion(d)}</strong>
          </p>
          {failed && d.error && <pre className="quote">{d.error}</pre>}
          {diag && (
            <div className="diagnosis">
              {diag.commits.length > 0 && (
                <>
                  <p>
                    <strong>Commits only the host has:</strong>
                  </p>
                  <pre className="quote">{diag.commits.join('\n')}</pre>
                  <p>ARIADNE never resets a host checkout when it has commits of its own. Bring them into the trunk by a PR or by hand, then Deploy now. Open log has the whole list.</p>
                </>
              )}
              {diag.commands.length > 0 && (
                <>
                  <p>
                    <strong>Realign runs exactly this</strong> (the first on this laptop, the second on the host, through your own ssh login):
                  </p>
                  <pre className="quote">{diag.commands.join('\n')}</pre>
                  <p>It refuses on the host unless the file trees match exactly and no tracked file has an uncommitted change. Then Deploy runs again from its first step.</p>
                </>
              )}
              {diag.refused && (
                <p>
                  <strong>Realign is refused:</strong> {diag.refused}.
                </p>
              )}
            </div>
          )}
          {!failed && d.warning && (
            <p>
              <strong>Heads up:</strong> {d.warning}
            </p>
          )}
          <DeploySteps deploy={d} />
          <p>
            <strong>{failed ? 'Deploy now' : 'Yes'}:</strong> the app runs {d.repo}'s deploy recipe from its first step, in {job.repoPath}
            {d.restart ? ', waits until no step is running (starting no queued job meanwhile), then closes ARIADNE and starts it again from there.' : '.'}
          </p>
          <p>
            <strong>{diag?.kind === 'diverged' ? 'Leave it' : 'Not now'}:</strong> nothing runs and this stops waiting on you. Deploy now on the job screen runs it later.
          </p>
          {d.restart && (
            <p>
              <strong>{FORCE_RESTART_LABEL}:</strong> the same, but once the recipe reaches the restart, any step still running is stopped (each comes back stopped
              with Resume, its work kept) instead of waited for.
            </p>
          )}
          {realigning && diag?.realign ? (
            <div className="ask" role="group" aria-label={diag.realign.question}>
              <strong>{diag.realign.question}</strong>
              <div className="actions">
                {button('Yes, realign', () => void answer({ type: 'DeployRealign', to: diag.realign?.to ?? '', ...on }).then(() => setRealigning(false)), true)}
                {button('No', () => setRealigning(false))}
              </div>
            </div>
          ) : forcing ? (
            <div className="ask" role="group" aria-label={forceRestartQuestion}>
              <strong>{forceRestartQuestion}</strong>
              <div className="actions">
                {button('Yes, force restart', () => void answer({ type: 'DeployAnswered', choice: 'yes', force: true, ...on }).then(() => setForcing(false)), true)}
                {button('No', () => setForcing(false))}
              </div>
            </div>
          ) : (
            <div className="actions">
              {diag?.realign && button(diag.realign.label, () => setRealigning(true), true)}
              {button(failed ? 'Deploy now' : 'Yes', () => answer({ type: 'DeployAnswered', choice: 'yes', ...on }), !diag?.realign)}
              {d.restart && button(FORCE_RESTART_LABEL, () => setForcing(true))}
              {failed && d.log && button('Open log', () => act(() => api.openDeployLog(job.id)))}
              {button(diag?.kind === 'diverged' ? 'Leave it' : 'Not now', () => answer({ type: 'DeployAnswered', choice: 'not-now', ...on }))}
            </div>
          )}
        </>
      );
      break;
    }
  }

  return (
    <section className={panelClass(item)}>
      <h3>{waitLabel(item)}</h3>
      {body}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

/**
 * The findings card's list: each open finding as its number, title and the first line of its Why, opening in place to the
 * whole finding as text (never run); the cleared ones only counted. A findings.md that doesn't read as findings is shown
 * whole, and a wait saved without its text says so: never nothing.
 */
export function FindingsList({ text }: { text: string | undefined }) {
  const view = findingsViewOf(text);
  if (view === null) return <p className="muted small">The findings text isn't on this card: read .work-loop/findings.md on the job screen.</p>;
  if (!view.parsed) {
    return (
      <>
        <p className="muted small">findings.md doesn't read as a list of findings, so here it is whole:</p>
        <pre className="quote findings-raw">{view.raw}</pre>
      </>
    );
  }
  return (
    <>
      <ul className="findings">
        {view.open.map((f) => (
          <li key={f.number}>
            <details>
              <summary>
                <strong>
                  {f.number}. {f.title}
                </strong>
                {f.why ? <span className="muted"> · {f.why}</span> : null}
              </summary>
              <pre className="quote finding-text">{f.text}</pre>
            </details>
          </li>
        ))}
      </ul>
      {view.cleared > 0 && <p className="muted small">{clearedLine(view.cleared)}</p>}
    </>
  );
}

/** A panel's classes: a stop is red, a data card amber (read) or red (fix), anything else the plain amber wait. */
function panelClass(item: StripItem): string {
  if (item.kind === 'stopped' || item.kind === 'sign-in' || item.kind === 'chain-stopped' || item.kind === 'partial') return 'wait stopped';
  if (item.kind === 'data-request') return `wait data-card ${dataCardOf(item).tone === 'fix' ? 'data-fix' : 'data-read'}`;
  return 'wait';
}

/**
 * A data card: the database, why it is asked, the SQL with Copy, a paste box and "I ran this" (off while the box is
 * empty). A fix is headed "Run this FIX" and drawn in its own colour (`data-fix`). A refused paste shows its why under it.
 * ARIADNE runs nothing: the person runs the SQL themselves.
 */
export function DataCard({ item, busy, onRan }: { item: DataRequestWait; busy: boolean; onRan: (result: string) => void }) {
  const [result, setResult] = useState('');
  const [copied, setCopied] = useState(false);
  const card = dataCardOf(item);
  const copy = (): void => {
    void navigator.clipboard.writeText(item.sql).then(() => setCopied(true));
  };
  return (
    <>
      <p className="ask">
        <strong {...(card.tone === 'fix' ? { className: 'data-fix-heading' } : {})}>{card.heading}</strong>
      </p>
      <p>
        <strong>Database:</strong> {item.database}
      </p>
      <p>
        <strong>Why:</strong> {item.why}
      </p>
      <p className="muted small">{card.note}</p>
      <pre className="data-sql">{item.sql}</pre>
      <div className="actions">
        <button type="button" onClick={copy}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <label className="field">
        <span>Paste the result here (rows only: a password, token or connection string is refused)</span>
        <textarea rows={5} value={result} onChange={(e) => setResult(e.target.value)} />
      </label>
      {item.refused && <p className="error">{item.refused}</p>}
      <div className="actions">
        <button type="button" className="primary" disabled={busy || !result.trim()} onClick={() => onRan(result)}>
          I ran this
        </button>
      </div>
    </>
  );
}

const DEPLOY_MARK = { pending: '·', running: '…', ok: '✓', skipped: '–', failed: '✗' } as const;

/** The recipe's steps, one line each with its result, and a skipped step's why or a failed step's output under its line. */
export function DeploySteps({ deploy }: { deploy: Deploy }) {
  if (deploy.steps.length === 0) return null;
  return (
    <ol className="activity deploy-steps">
      {deploy.steps.map((s, i) => (
        <li key={i} className={`deploy-step ${s.state}`}>
          <span aria-label={s.state}>{DEPLOY_MARK[s.state]}</span> {s.line}
          {s.output && <pre className="quote">{s.output}</pre>}
        </li>
      ))}
    </ol>
  );
}

/**
 * A prompt as Nick reads it (his brief, 12 Dec 2026): a plain yes/no question, what each answer does, and why it needs
 * him. The command and the safety check's reasoning are under Details, closed.
 */
function ApprovalCard({ approval }: { approval: PendingApproval }) {
  const { verdict, description } = approval;
  const question = verdict?.question ?? (approval.tool === 'Bash' ? "Let this step run a command it isn't cleared for?" : `Let this step use ${approval.tool}?`);
  const yes = verdict?.yes ?? (description ? `the step goes ahead: ${description}.` : 'the step goes ahead.');
  return (
    <>
      <p className="ask">
        <strong>{question}</strong>
      </p>
      <p>
        <strong>Yes:</strong> {yes}
      </p>
      <p>
        <strong>No:</strong> the step is told no, and finds another way or asks you how to carry on.
      </p>
      {approval.reason && <p>Why it's asking: {approval.reason}.</p>}
      <details>
        <summary>Details</summary>
        {description && <p>The step says: {description}</p>}
        <pre className="quote">{approval.summary}</pre>
        {verdict && <VerdictLine verdict={verdict} />}
      </details>
    </>
  );
}

/** The safety check's reasoning, under Details. */
function VerdictLine({ verdict }: { verdict: Verdict }) {
  const lead = { allow: verdict.local ? 'Safe, and stays in the job.' : 'Safe.', deny: 'Could do harm.', ask: 'Your call.', none: 'No advice.' }[
    verdict.call
  ];
  return (
    <p className={`verdict ${verdict.call}`}>
      The safety check: <strong>{lead}</strong> {verdict.why}
    </p>
  );
}
