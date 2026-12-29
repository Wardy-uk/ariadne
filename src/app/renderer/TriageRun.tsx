// Triage runs, from the header: start a run over pasted ticket keys, over your own open tickets, or over every open ND (Chapter) or
// NT (Current Tier) match, the last two as a list with a tick per ticket (with a ticket limit and a spend limit), watch it, stop it,
// and review each ticket's verdict. Everything is drawn from `AppState.triageRuns` (src/app/triageRunView.ts). A run reads Jira
// and writes nothing; Approve, Correct and Skip never call a model, and approving drafts the verdict's Jira card (written only when
// that card is approved on its own) once no run is going.

import { useEffect, useState } from 'react';
import { VERDICTS, VERDICT_LABEL } from '../../core/triage.js';
import type { TriageProject } from '../../core/triagerun.js';
import type { ListedTicket, TriageChoicesRead } from '../../runner/workitems.js';
import {
  type RunRowView,
  type RunView,
  type SearchChoices,
  type StartSource,
  type TriageRunsPanel,
  choicesNeedRead,
  countLine,
  readFirstNote,
  searchKey,
  searchOf,
  searchReady,
  tickedKeys,
} from '../triageRunView.js';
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

type Found = { key: string; rows: ListedTicket[]; truncated: boolean };

function StartForm({ panel }: { panel: TriageRunsPanel }) {
  const api = useApi();
  const [source, setSource] = useState<StartSource>('paste');
  const [keys, setKeys] = useState('');
  const [tickets, setTickets] = useState(String(panel.defaults.maxTickets));
  const [spend, setSpend] = useState(panel.defaults.maxSpend.toFixed(2));
  const [said, setSaid] = useState<string | null>(null);
  const [project, setProject] = useState<TriageProject | 'both'>('ND');
  const [value, setValue] = useState('');
  const [choices, setChoices] = useState<TriageChoicesRead | { why: string } | 'reading' | null>(null);
  const [found, setFound] = useState<Found | null>(null);
  const [finding, setFinding] = useState(false);
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());

  const listed = source !== 'paste';
  const searching: SearchChoices = { source: source === 'filter' ? 'filter' : 'mine', project: source === 'filter' && project === 'both' ? 'ND' : project, value };
  const key = searchKey(searching);
  // A list belongs to the choices it was found with: change any of them and it is gone, so a stale list can never be started.
  const shown = found !== null && found.key === key && listed ? found : null;

  // The dropdowns' values come from Jira, the first time a list form is opened, and again when the Jira account hold (`panel.hold`)
  // changes while the last read failed: a read made under the hold answers its why, and nothing else would read it again once it lifts.
  useEffect(() => {
    if (!choicesNeedRead(listed, choices)) return;
    setChoices('reading');
    void (api.triageRunChoices?.() ?? Promise.resolve({ why: 'Not available here.' })).then(setChoices);
  }, [listed, panel.hold]); // eslint-disable-line react-hooks/exhaustive-deps

  if (panel.active) return null;

  const options = choices === null || choices === 'reading' || 'why' in choices ? [] : searching.project === 'ND' ? choices.chapters : searching.project === 'NT' ? choices.tiers : [];
  const find = (): void => {
    setFinding(true);
    setSaid(null);
    void (api.triageRunFind?.(searchOf(searching)) ?? Promise.resolve({ why: 'Not available here.' })).then((got) => {
      setFinding(false);
      if ('why' in got) {
        setFound(null);
        setSaid(got.why);
      } else {
        setFound({ key, rows: got.rows, truncated: got.truncated });
        setUnticked(new Set());
      }
    });
  };
  const toSend = shown === null ? [] : tickedKeys(shown.rows, unticked);
  const start = (): void =>
    void (source === 'paste' ? (api.triageRunStart?.(keys, tickets, spend) ?? Promise.resolve('Not available here.')) : (api.triageRunStartKeys?.(toSend, tickets, spend) ?? Promise.resolve('Not available here.'))).then(setSaid);
  const canStart = panel.hold === null && (source === 'paste' ? keys.trim() !== '' : toSend.length > 0);
  const toggle = (k: string): void => setUnticked((u) => { const n = new Set(u); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const choose = (next: StartSource): void => {
    setSource(next);
    setSaid(null);
    if (next === 'filter' && project === 'both') setProject('ND');
  };
  const pick = (next: TriageProject | 'both'): void => {
    setProject(next);
    setValue('');
  };
  return (
    <div className="panel triage-start">
      <div className="triage-source" role="group" aria-label="Where the keys come from">
        {(['paste', 'mine', 'filter'] as const).map((s) => (
          <button key={s} type="button" className={source === s ? 'active' : ''} aria-pressed={source === s} onClick={() => choose(s)}>
            {SOURCE_LABEL[s]}
          </button>
        ))}
      </div>
      {source === 'paste' && (
        <label className="field">
          <span>Ticket keys (ND or NT, any separator)</span>
          <textarea rows={3} value={keys} onChange={(e) => setKeys(e.target.value)} placeholder="ND-101 ND-102 NT-45" />
        </label>
      )}
      {listed && (
        <>
          <p className="muted">{source === 'mine' ? 'Your open tickets (assigned to you), oldest first.' : 'Every open ticket with the chapter or tier you choose, whoever has it, oldest first.'}</p>
          <div className="triage-limits">
            <label className="field">
              <span>Project</span>
              <select value={searching.project} onChange={(e) => pick(e.target.value as TriageProject | 'both')} aria-label="Project">
                <option value="ND">ND</option>
                <option value="NT">NT</option>
                {source === 'mine' && <option value="both">ND and NT</option>}
              </select>
            </label>
            {searching.project !== 'both' && (
              <label className="field">
                <span>{searching.project === 'ND' ? 'Chapter' : 'Current Tier'}</span>
                <select value={value} onChange={(e) => setValue(e.target.value)} aria-label={searching.project === 'ND' ? 'Chapter' : 'Current Tier'}>
                  <option value="">{source === 'mine' ? (searching.project === 'ND' ? 'Any chapter' : 'Any tier') : searching.project === 'ND' ? 'Choose a chapter' : 'Choose a tier'}</option>
                  {options.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button type="button" disabled={panel.hold !== null || finding || !searchReady(searching) || choices === 'reading'} onClick={find}>
              {finding ? 'Finding…' : 'Find'}
            </button>
          </div>
          {choices === 'reading' && <p className="muted">Reading choices from Jira…</p>}
          {choices !== null && choices !== 'reading' && 'why' in choices && <p className="error">{choices.why}</p>}
        </>
      )}
      {shown !== null && (
        <TicketList found={shown} unticked={unticked} toggle={toggle} tickAll={() => setUnticked(new Set())} untickAll={() => setUnticked(new Set(shown.rows.map((r) => r.key)))} ticked={toSend.length} />
      )}
      <div className="triage-limits">
        <label className="field">
          <span>Max tickets</span>
          <input value={tickets} inputMode="numeric" onChange={(e) => setTickets(e.target.value)} />
        </label>
        <label className="field">
          <span>Max spend $ (API-equivalent)</span>
          <input value={spend} inputMode="decimal" onChange={(e) => setSpend(e.target.value)} />
        </label>
        <button type="button" disabled={!canStart} onClick={start}>
          {source === 'paste' || shown === null ? 'Start run' : `Start run (${toSend.length})`}
        </button>
      </div>
      {panel.hold !== null && <p className="muted">{panel.hold}</p>}
      {said !== null && <p className="error">{said}</p>}
    </div>
  );
}

const SOURCE_LABEL: Record<StartSource, string> = { paste: 'Paste keys', mine: 'My tickets', filter: 'By filter' };

/** The matching tickets, each with a tick: only the ticked ones are run. Reads nothing and starts nothing by itself. */
function TicketList(p: { found: Found; unticked: ReadonlySet<string>; toggle: (key: string) => void; tickAll: () => void; untickAll: () => void; ticked: number }) {
  const note = readFirstNote(p.ticked);
  return (
    <div className="triage-list">
      <div className="triage-list-head">
        <strong>{countLine(p.found.rows.length, p.found.truncated)}</strong>
        <span className="muted">{p.ticked} ticked</span>
        <button type="button" className="link" onClick={p.tickAll}>
          Tick all
        </button>
        <button type="button" className="link" onClick={p.untickAll}>
          Untick all
        </button>
      </div>
      {note !== '' && <p className="muted">{note}</p>}
      <ul className="triage-pick">
        {p.found.rows.map((r) => (
          <li key={r.key}>
            <label>
              <input type="checkbox" checked={!p.unticked.has(r.key)} onChange={() => p.toggle(r.key)} aria-label={r.key} />
              <strong>{r.key}</strong>
              <span className="triage-title">{r.summary}</span>
              <span className="muted">{r.status}</span>
              <span className="muted">{r.created.slice(0, 10)}</span>
            </label>
          </li>
        ))}
      </ul>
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
