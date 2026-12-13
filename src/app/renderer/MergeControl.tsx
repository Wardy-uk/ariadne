// Merge, wherever an open PR shows: the PR opened panel in Waiting on you, the PR card, and the job screen's PR line.
// One component, so the three never disagree. What it shows comes from mergeViewOf (board.ts); the app reads the PR
// fresh before it merges, and the machine refuses a merge that isn't safe on that reading.

import { useState } from 'react';
import type { Job } from '../../core/job.js';
import type { Answer } from '../api.js';
import { mergeViewOf } from '../board.js';
import { useHostWindow } from './apiContext.js';

/**
 * - Merge, enabled only when it is safe; otherwise greyed, with why beside it.
 * - Merge when checks pass, while only running checks hold it back; once armed, the line saying so and Cancel.
 * - Bring up to date beside a conflict, when `bringUpToDate` (the job screen's PR line has its own).
 * - Clicking Merge (or Merge when checks pass) asks one question in place: "Merge PR #20 into main, then restart
 *   ARIADNE?", Yes, merge / No. Nothing else asks.
 * - A PR not on GitHub: Open the PR in Azure DevOps (or TFS), which only opens it. It never merges.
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
      <div className="merge-control">
        <button type="button" className={small} onClick={() => void window.workLoop.openPr(view.url)}>
          {view.label}
        </button>
      </div>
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
    void answer(whenChecksPass ? { type: 'MergeWhenReady', on: true } : { type: 'MergePr' }, whenChecksPass ? 'Reading the PR…' : 'Merging…');
  };
  const error = said ?? view.error;

  if (asking) {
    return (
      <div className="merge-control ask" role="group" aria-label={asking.text}>
        <strong>{asking.text}</strong>
        <button type="button" className={`primary ${small}`} onClick={() => yes(asking.whenChecksPass)}>
          {asking.whenChecksPass ? 'Yes, merge when they pass' : 'Yes, merge'}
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
        Merge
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
