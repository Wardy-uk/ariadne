// A triage's verdict on the job screen: the verdict and its confidence, what settled it, the evidence, the next human step,
// and any drafts (a support fix's reply, a need-information question), each marked as a draft with a Copy button.
// ARIADNE sends none of it: the panel only shows text and puts it on the clipboard.

import { useState } from 'react';
import type { Job } from '../../core/job.js';
import { type TriageDraft, triageViewOf } from '../board.js';

function DraftBox({ draft }: { draft: TriageDraft }) {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void navigator.clipboard.writeText(draft.text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      },
      () => setCopied(false),
    );
  };
  return (
    <div className="verdict-draft" aria-label={draft.heading}>
      <h3>{draft.heading}</h3>
      {draft.who && <p className="meta">For: {draft.who}</p>}
      <p className="meta small verdict-draft-note">{draft.note}</p>
      <pre>{draft.text}</pre>
      <div className="actions">
        <button type="button" className="small" onClick={copy}>
          {copied ? 'Copied' : `Copy ${draft.heading.toLowerCase()}`}
        </button>
      </div>
    </div>
  );
}

/** The verdict section; nothing for a job that didn't end with one. */
export function TriagePanel({ job }: { job: Job }) {
  const view = triageViewOf(job);
  if (view === null) return null;
  return (
    <section className={`panel verdict verdict-${view.confidence}`} aria-label="Verdict">
      <h2>Verdict: {view.heading}</h2>
      <p className="meta">{view.settledBy}</p>
      <p>{view.summary}</p>
      <h3>Evidence</h3>
      <ul>
        {view.evidence.map((e, i) => (
          <li key={i}>{e}</li>
        ))}
      </ul>
      <h3>Next step</h3>
      <p className="verdict-next">{view.nextStep}</p>
      {view.carriedOn && <p className="meta">{view.carriedOn}</p>}
      {view.steps && (
        <>
          <h3>Steps</h3>
          <ol>
            {view.steps.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ol>
        </>
      )}
      {view.check && (
        <>
          <h3>Check it worked</h3>
          <p>{view.check}</p>
        </>
      )}
      {view.drafts.map((d) => (
        <DraftBox key={d.heading} draft={d} />
      ))}
    </section>
  );
}
