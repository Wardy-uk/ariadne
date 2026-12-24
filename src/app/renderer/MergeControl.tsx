// Merge, wherever an open PR shows: the PR opened panel in Waiting on you, the PR card, and the job screen's PR line.
// One component, so the three never disagree. What it shows comes from mergeViewOf (board.ts); the app reads the PR
// fresh before it merges, and the machine refuses a merge that isn't safe on that reading.

import { useState } from 'react';
import type { Job, PrDraft } from '../../core/job.js';
import type { Answer } from '../api.js';
import { mergeViewOf } from '../board.js';
import { useHostWindow } from './apiContext.js';

/**
 * - Merge, enabled only when it is safe; otherwise greyed, with why beside it.
 * - Merge when checks pass, while only running checks hold it back; once armed, the line saying so and Cancel.
 * - Bring up to date beside a conflict, when `bringUpToDate` (the job screen's PR line has its own).
 * - Clicking Merge (or Merge when checks pass) asks one question in place: "Merge PR #20 into main, then restart
 *   ARIADNE?", Yes, merge / No. Nothing else asks.
 * - A PR not on GitHub: Open the PR in Azure DevOps (or TFS), which only opens it. It never merges. On an on-premises
 *   TFS it opens TFS's create-PR page, with the PR's title and description beside it to copy (`DraftCopy`).
 */
export function MergeControl({ job, bringUpToDate = false, compact = false }: { job: Job; bringUpToDate?: boolean; compact?: boolean }) {
  const window = useHostWindow();
  const [asking, setAsking] = useState<{ text: string; whenChecksPass: boolean } | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  /** What the app is doing for Nick's last click, shown in place of the buttons until it answers. */
  const [working, setWorking] = useState<string | null>(null);
  const view = mergeViewOf(job);
  if (view === null) return null;
  const small = compact ? 'small' : '';

  if (view.kind === 'open-in') {
    return (
      <>
        <div className="merge-control">
          <button type="button" className={view.tfs ? `primary ${small}` : small} onClick={() => void window.workLoop.openPr(view.url)}>
            {view.label}
          </button>
          {view.draft && compact && <DraftCopy draft={view.draft} compact />}
          {view.conflict && bringUpToDate && <BringUpToDate jobId={job.id} compact={compact} />}
        </div>
        {view.draft && !compact && <DraftCopy draft={view.draft} compact={false} />}
      </>
    );
  }

  const answer = async (a: Answer, doing: string): Promise<void> => {
    setWorking(doing);
    setSaid(null);
    setSaid(await window.workLoop.answer(job.id, a));
    setWorking(null);
  };
  const ask = async (whenChecksPass: boolean): Promise<void> => {
    setSaid(null);
    setAsking({ text: await window.workLoop.mergeQuestion(job.id, whenChecksPass), whenChecksPass });
  };
  const yes = (whenChecksPass: boolean): void => {
    setAsking(null);
    // The app reads the PR fresh first: Merge waits for gh's answer, so its reason shows here if it refuses.
    void answer(
      whenChecksPass ? { type: 'MergeWhenReady', on: true } : view.multi ? { type: 'MergeAll', primary: '', order: [] } : { type: 'MergePr' },
      whenChecksPass ? 'Reading the PR…' : 'Merging…',
    );
  };
  const error = said ?? view.error;

  if (asking) {
    return (
      <div className="merge-control ask" role="group" aria-label={asking.text}>
        <strong>{asking.text}</strong>
        <button type="button" className={`primary ${small}`} onClick={() => yes(asking.whenChecksPass)}>
          {asking.whenChecksPass ? 'Yes, merge when they pass' : view.multi ? 'Yes, merge all' : 'Yes, merge'}
        </button>
        <button type="button" className={small} onClick={() => setAsking(null)}>
          No
        </button>
      </div>
    );
  }

  if (view.merging || working !== null) {
    return (
      <div className="merge-control">
        <span className="meta">{view.merging ? 'Merging…' : working}</span>
      </div>
    );
  }

  if (view.armed) {
    return (
      <div className="merge-control">
        <span className="meta">{view.armedLine}</span>
        <button type="button" className={small} onClick={() => void answer({ type: 'MergeWhenReady', on: false }, 'Cancelling…')}>
          Cancel
        </button>
        {error && <span className="error small">{error}</span>}
      </div>
    );
  }

  return (
    <div className="merge-control">
      <button type="button" className={`primary ${small}`} disabled={view.block !== null} onClick={() => void ask(false)}>
        {view.multi ? 'Merge all' : 'Merge'}
      </button>
      {view.block !== null && <span className="meta merge-why">{view.block}</span>}
      {view.offerWhenPass && (
        <button type="button" className={small} onClick={() => void ask(true)}>
          Merge when checks pass
        </button>
      )}
      {view.conflict && bringUpToDate && (
        <button type="button" className={small} onClick={() => void answer({ type: 'BringUpToDate' }, 'Starting Bring up to date…')}>
          Bring up to date
        </button>
      )}
      {error && <span className="error small">{error}</span>}
    </div>
  );
}

/**
 * Bring up to date beside a PR not on GitHub that conflicts (on TFS, read with git alone): its own component, so the
 * Open the PR button beside it still only opens the link.
 */
function BringUpToDate({ jobId, compact }: { jobId: string; compact: boolean }) {
  const window = useHostWindow();
  const [working, setWorking] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  if (working) return <span className="meta">Starting Bring up to date…</span>;
  const start = async (): Promise<void> => {
    setWorking(true);
    setSaid(await window.workLoop.answer(jobId, { type: 'BringUpToDate' }));
    setWorking(false);
  };
  return (
    <>
      <button type="button" className={compact ? 'small' : ''} onClick={() => void start()}>
        Bring up to date
      </button>
      {said && <span className="error small">{said}</span>}
    </>
  );
}

/**
 * A TFS PR's title and description, for Nick to paste into TFS's create-PR page when the app couldn't make the PR (its
 * `why` above them): each with its Copy button, "Copied" for 2 s after a click. Compact (the card) shows the why and the
 * two buttons only.
 */
export function DraftCopy({ draft, compact }: { draft: PrDraft; compact: boolean }) {
  const [copied, setCopied] = useState<'title' | 'body' | null>(null);
  const copy = (what: 'title' | 'body'): void => {
    void navigator.clipboard.writeText(what === 'title' ? draft.title : draft.body).then(
      () => {
        setCopied(what);
        setTimeout(() => setCopied((now) => (now === what ? null : now)), 2000);
      },
      () => setCopied(null),
    );
  };
  const button = (what: 'title' | 'body', label: string) => (
    <button type="button" className="small" onClick={() => copy(what)}>
      {copied === what ? 'Copied' : label}
    </button>
  );
  // Why the app couldn't make the PR itself (a job saved before this has no why: no line).
  const why = draft.why ?? null;
  if (compact) {
    return (
      <>
        {why && <span className="meta merge-why">ARIADNE couldn't make the PR: {why}</span>}
        {button('title', 'Copy title')}
        {button('body', 'Copy description')}
      </>
    );
  }
  return (
    <div className="pr-draft" aria-label="The PR's title and description">
      {why && <p className="meta small pr-draft-why">ARIADNE couldn't make the PR: {why}. Make it on TFS's page with the title and description below.</p>}
      <p className="pr-draft-title">
        <strong>{draft.title}</strong> {button('title', 'Copy title')}
      </p>
      <pre className="pr-draft-body">{draft.body}</pre>
      <div className="actions">{button('body', 'Copy description')}</div>
    </div>
  );
}
