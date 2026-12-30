// A triage's verdict on the job screen: the verdict and its confidence, what settled it, the evidence, the next human step,
// and any drafts (a support fix's reply, a need-information question), each marked as a draft with a Copy button.
// ARIADNE sends none of it: the panel only shows text and puts it on the clipboard. An escalate verdict also shows the Tier 3
// screen's seven fields as drafts (or gaps); the panel never moves the ticket, changes its tier or writes a field.

import { useState } from 'react';
import type { Job } from '../../core/job.js';
import { type EscalationRow, type EscalationView, type TriageDraft, triageViewOf } from '../board.js';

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

function FieldRow({ row }: { row: EscalationRow }) {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    if (row.text === null) return;
    void navigator.clipboard.writeText(row.text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      },
      () => setCopied(false),
    );
  };
  return (
    <div className={row.gap ? 'escalation-row escalation-gap' : 'escalation-row'} aria-label={row.label}>
      <h4>
        {row.label}
        <span className="field-id">{row.fieldId}</span>
      </h4>
      {row.text === null ? (
        <p className="gap-text">Gap: fill this in</p>
      ) : (
        <>
          <p className="meta small verdict-draft-note">{row.note}</p>
          <pre>{row.text}</pre>
        </>
      )}
      <div className="actions">
        <button type="button" className="small" onClick={copy} disabled={row.text === null}>
          {copied ? 'Copied' : `Copy ${row.label}`}
        </button>
      </div>
    </div>
  );
}

/** An escalate verdict's Tier 3 draft: the four conditions and seven fields, each copied on its own. It has no control that moves or writes anything. */
function EscalationBlock({ view }: { view: EscalationView }) {
  return (
    <div className="escalation" aria-label="Escalation draft">
      <h3>Escalation draft</h3>
      <p className="meta">{view.line}</p>
      <h4>Before you escalate (SOP-007)</h4>
      <ul className="escalation-conditions">
        {view.conditions.map((c) => (
          <li key={c.text}>
            {c.text}: {c.state === 'drafted' ? 'drafted below, check it' : 'confirm with a colleague first'}
          </li>
        ))}
      </ul>
      {view.rows.map((r) => (
        <FieldRow key={r.fieldId} row={r} />
      ))}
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
      {view.escalation && <EscalationBlock view={view.escalation} />}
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
