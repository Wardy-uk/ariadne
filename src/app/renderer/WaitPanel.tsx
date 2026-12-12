// One thing a job waits on Nick for, with what he can answer. The same panel sits in the Waiting on you strip and
// on the job screen, and answers through the same runner calls the dev host used.

import { useState } from 'react';
import type { Job, Verdict } from '../../core/job.js';
import type { Answer } from '../api.js';
import { type WaitItem, waitLabel } from '../board.js';
import type { KnownRepo } from '../request.js';
import { CancelButton } from './CancelButton.js';
import { JiraWritePanel } from './JiraWritePanel.js';
import { RepoFound } from './RepoFound.js';

export function WaitPanel({ job, item, repos, onOpen }: { job: Job; item: WaitItem; repos: KnownRepo[]; onOpen?: () => void }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const act = async (call: () => Promise<string | null>): Promise<void> => {
    setBusy(true);
    setError(null);
    const why = await call();
    setBusy(false);
    if (why) setError(why);
    else setText('');
  };
  const answer = (a: Answer) => act(() => window.workLoop.answer(job.id, a));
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
          {item.approval.verdict && <VerdictLine verdict={item.approval.verdict} />}
          {item.approval.description ? (
            <p>
              The running step wants to: <strong>{item.approval.description}</strong>
            </p>
          ) : (
            <p>The running step asks to use a tool:</p>
          )}
          <pre className="quote">{item.approval.summary}</pre>
          {item.approval.reason && <p className="muted">Why it asked: {item.approval.reason}</p>}
          <div className="actions">
            {button('Allow', () => act(() => window.workLoop.approve(item.approval.id, true)), true)}
            {button('Deny', () => act(() => window.workLoop.approve(item.approval.id, false)))}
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
    case 'approve-plan':
      body = (
        <>
          <p>The plan is written. Nothing is built until you approve it.</p>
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
    case 'open-pr':
      body = (
        <>
          <p>The independent review passed. The app pushes the branch and opens the PR.</p>
          <div className="actions">{button('Open the PR', () => answer({ type: 'OpenPrApproved' }), true)}</div>
        </>
      );
      break;
    case 'findings-remain':
      body = (
        <>
          <p>{item.openFindings} finding(s) are still open after the re-check.</p>
          <div className="actions">
            {button('Fix again', () => answer({ type: 'FindingsDecision', choice: 'fix-again' }), true)}
            {button('Open the PR anyway', () => answer({ type: 'FindingsDecision', choice: 'open-pr-anyway' }))}
          </div>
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
    case 'repo-found':
      body = <RepoFound job={job} repo={item.repo} why={item.why} repos={repos} />;
      break;
    case 'stopped':
      body = (
        <>
          <pre className="quote">{item.reason}</pre>
          <div className="actions">
            {button('Resume', () => answer({ type: 'Resume' }), true)}
            <CancelButton job={job} done={(said, cancelled) => setError(cancelled ? null : said)} />
          </div>
        </>
      );
      break;
    case 'jira-write':
      // Keyed by the write and its state, so a retry or the next write starts from its own draft.
      body = <JiraWritePanel key={`${item.write.id}:${item.write.state}`} job={job} write={item.write} />;
      break;
  }

  return (
    <section className={`wait ${item.kind === 'stopped' ? 'stopped' : ''}`}>
      <h3>{waitLabel(item)}</h3>
      {body}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

/** The safety check's advice, first on the card: what to click and why, in one line. Nick still decides. */
function VerdictLine({ verdict }: { verdict: Verdict }) {
  const lead = { checking: 'Checking whether this is safe…', allow: 'Looks safe: allow.', deny: 'Deny.', ask: 'Your call.', none: 'No advice.' }[
    verdict.call
  ];
  return (
    <p className={`verdict ${verdict.call}`}>
      <strong>{lead}</strong> {verdict.why}
    </p>
  );
}
