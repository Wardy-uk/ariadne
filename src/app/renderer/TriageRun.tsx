// Triage runs, from the header: start a run over a list of ticket keys (with a ticket limit and a spend limit), watch it, stop it,
// and review each ticket's verdict. Everything is drawn from `AppState.triageRuns` (src/app/triageRunView.ts). A run reads Jira
// and writes nothing; Approve, Correct and Skip never call a model, and approving drafts the verdict's Jira card (written only when
// that card is approved on its own) once no run is going.

import { useState } from 'react';
import { VERDICTS, VERDICT_LABEL } from '../../core/triage.js';
import type { RunRowView, RunView, TriageRunsPanel } from '../triageRunView.js';
import { useApi } from './apiContext.js';

export function TriageRun({ panel, open }: { panel: TriageRunsPanel; open: (jobId: string) => void }) {
  return (
    <main className="page triage-run">
      <h1>Triage runs</h1>
      <p className="muted">
        A list of ND or NT keys, triaged oldest first, one at a time. A run reads Jira and changes nothing: no Jira writes, no repo changes.
        A ticket that asks a question or fails is parked and the run goes on.
      </p>
      <StartForm panel={panel} />
      {panel.runs.map((run) => (
        <RunBlock key={run.id} run={run} open={open} />
      ))}
    </main>
  );
}

function StartForm({ panel }: { panel: TriageRunsPanel }) {
  const api = useApi();
  const [keys, setKeys] = useState('');
  const [tickets, setTickets] = useState(String(panel.defaults.maxTickets));
  const [spend, setSpend] = useState(panel.defaults.maxSpend.toFixed(2));
  const [said, setSaid] = useState<string | null>(null);
  if (panel.active) return null;
  const start = (): void => void (api.triageRunStart?.(keys, tickets, spend) ?? Promise.resolve('Not available here.')).then(setSaid);
  return (
    <div className="panel triage-start">
      <label className="field">
        <span>Ticket keys (ND or NT, any separator)</span>
        <textarea rows={3} value={keys} onChange={(e) => setKeys(e.target.value)} placeholder="ND-101 ND-102 NT-45" />
      </label>
      <div className="triage-limits">
        <label className="field">
          <span>Max tickets</span>
          <input value={tickets} inputMode="numeric" onChange={(e) => setTickets(e.target.value)} />
        </label>
        <label className="field">
          <span>Max spend $ (API-equivalent)</span>
          <input value={spend} inputMode="decimal" onChange={(e) => setSpend(e.target.value)} />
        </label>
        <button type="button" disabled={panel.hold !== null || keys.trim() === ''} onClick={start}>
          Start run
        </button>
      </div>
      {panel.hold !== null && <p className="muted">{panel.hold}</p>}
      {said !== null && <p className="error">{said}</p>}
    </div>
  );
}

function RunBlock({ run, open }: { run: RunView; open: (jobId: string) => void }) {
  const api = useApi();
  const [said, setSaid] = useState<string | null>(null);
  return (
    <section className="panel triage-run-block">
      <h2 className="triage-run-line">
        <span>{run.line}</span>
        {run.active && (
          <button type="button" onClick={() => void (api.triageRunStop?.() ?? Promise.resolve(null)).then(setSaid)}>
            Stop
          </button>
        )}
      </h2>
      {said !== null && <p className="error">{said}</p>}
      <ul className="triage-rows">
        {run.rows.map((row) => (
          <Row key={row.key} runId={run.id} row={row} open={open} />
        ))}
      </ul>
    </section>
  );
}

function Row({ runId, row, open }: { runId: string; row: RunRowView; open: (jobId: string) => void }) {
  const api = useApi();
  const [editing, setEditing] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const [step, setStep] = useState(row.verdict?.nextStep ?? '');
  const [word, setWord] = useState('');
  const review = (action: 'approve' | 'correct' | 'skip', correction?: { nextStep: string; verdict?: string }): void =>
    void (api.triageRunReview?.(runId, row.key, action, correction) ?? Promise.resolve('Not available here.')).then((why) => {
      setSaid(why);
      if (why === null) setEditing(false);
    });
  return (
    <li className={`triage-row ${row.state}`}>
      <div className="triage-head">
        <strong>{row.key}</strong>
        <span className="triage-title">{row.title}</span>
        {row.status !== '' && <span className="muted">{row.status}</span>}
        {row.jobId !== null && (
          <button type="button" className="link" onClick={() => open(row.jobId as string)}>
            Open job
          </button>
        )}
      </div>
      <div className="triage-outcome">
        {row.outcome}
        {row.verdict?.original != null && (
          <span className="muted"> (was: {VERDICT_LABEL[row.verdict.original.verdict]} · {row.verdict.original.nextStep})</span>
        )}
      </div>
      {row.decided !== '' && <div className="triage-decided">{row.decided}</div>}
      {row.note !== '' && <div className="muted">{row.note}</div>}
      {(row.canApprove || row.canSkip) && !editing && (
        <div className="triage-actions">
          {row.canApprove && (
            <>
              <button type="button" onClick={() => review('approve')}>
                Approve
              </button>
              <button type="button" onClick={() => setEditing(true)}>
                Correct
              </button>
            </>
          )}
          {row.canSkip && (
            <button type="button" onClick={() => review('skip')}>
              Skip
            </button>
          )}
        </div>
      )}
      {editing && (
        <div className="triage-correct">
          <select value={word} onChange={(e) => setWord(e.target.value)} aria-label="Verdict">
            <option value="">Keep the verdict</option>
            {VERDICTS.map((v) => (
              <option key={v} value={v}>
                {VERDICT_LABEL[v]}
              </option>
            ))}
          </select>
          <input value={step} onChange={(e) => setStep(e.target.value)} aria-label="Next step" />
          <button type="button" onClick={() => review('correct', { nextStep: step, ...(word !== '' ? { verdict: word } : {}) })}>
            Save and approve
          </button>
          <button type="button" className="link" onClick={() => setEditing(false)}>
            Cancel
          </button>
        </div>
      )}
      {said !== null && <p className="error">{said}</p>}
    </li>
  );
}
