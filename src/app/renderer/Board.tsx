// My agents: the one box, the Waiting on you strip, and the board by stage.

import { useState } from 'react';
import { displayTitle } from '../../core/title.js';
import type { AppState } from '../api.js';
import { boardOf, formatDuration } from '../board.js';
import type { TicketAsk } from '../request.js';
import { JobId } from './JobId.js';
import { UpNextColumn } from './UpNextColumn.js';
import { WaitPanel } from './WaitPanel.js';

export function Board({ state, now, open }: { state: AppState; now: number; open: (jobId: string) => void }) {
  const board = boardOf(state.jobs, now);
  return (
    <main className="page">
      <StartBox state={state} />

      {board.waiting.length > 0 && (
        <section aria-labelledby="waiting-h" className="waiting">
          <h2 id="waiting-h">Waiting on you</h2>
          <div className="waiting-grid">
            {/* One block per job: a job asking two things at once (two fetches in parallel) shows its request once. */}
            {board.waiting.map(({ job, items }) => (
              <div key={job.id} className="waiting-item">
                <button type="button" className="link" onClick={() => open(job.id)}>
                  {displayTitle(job)}
                </button>
                <JobId id={job.id} />
                {items.map((item) => (
                  <WaitPanel
                    key={item.kind === 'approval' ? item.approval.id : item.kind}
                    job={job}
                    item={item}
                    repos={state.repos}
                    onOpen={() => open(job.id)}
                  />
                ))}
              </div>
            ))}
          </div>
        </section>
      )}

      <section aria-label="Board" className="board">
        <UpNextColumn state={state} />
        {board.columns.map((c) => (
          <div key={c.stage} className="column">
            <h2>
              {c.label} <span className="count">{c.cards.length}</span>
            </h2>
            {/* Three lines at most, each cut with … : the title; repo, step and time; the wait. The id is in the tooltip. */}
            {c.cards.map((k) => (
              <button
                key={k.id}
                type="button"
                className={`card ${k.state}`}
                title={`${k.title}\nJob ${k.id}`}
                onClick={() => open(k.id)}
              >
                <span className="card-line card-title">{k.title}</span>
                <span className="card-line card-meta">{[k.repo, k.now, formatDuration(k.inStageMs)].filter(Boolean).join(' · ')}</span>
                {k.wait && <span className="card-line card-wait">{k.wait}</span>}
              </button>
            ))}
          </div>
        ))}
      </section>
    </main>
  );
}

function StartBox({ state }: { state: AppState }) {
  const [text, setText] = useState('');
  const [repo, setRepo] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<TicketAsk | null>(null);
  // Nick's answer to the ask, kept until the text changes: if the start then needs a repo, it doesn't ask again.
  const [answered, setAnswered] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  /** `ticket`: left out, the text decides; the key or null answers "Is this work on ND-615?". */
  const start = async (ticket: string | null | undefined = answered): Promise<void> => {
    setAnswered(ticket);
    setBusy(true);
    setError(null);
    setAsk(null);
    const result = await window.workLoop.start(text, repo || null, ticket);
    setBusy(false);
    if (typeof result === 'string') {
      setError(result);
      return;
    }
    if (result) {
      setAsk(result);
      return;
    }
    // A repo picked for one job must not carry over to the next.
    setText('');
    setRepo('');
    setAnswered(undefined);
  };

  return (
    <form
      className="start"
      onSubmit={(e) => {
        e.preventDefault();
        void start();
      }}
    >
      <label className="field grow">
        <span>New job: a ticket, or plain words</span>
        <input
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setAsk(null);
            setAnswered(undefined);
          }}
          placeholder="ND-1244, or what you want done in plain words"
        />
      </label>
      <label className="field">
        <span>Repo</span>
        <select value={repo} onChange={(e) => setRepo(e.target.value)}>
          <option value="">Named in the request</option>
          {state.repos.map((r) => (
            <option key={r.path} value={r.path}>
              {r.name}
            </option>
          ))}
        </select>
      </label>
      <div className="field">
        <span>Run</span>
        <span className="fixed">On this laptop, now</span>
      </div>
      <button type="submit" className="primary" disabled={busy || !text.trim()}>
        Start job
      </button>
      {ask && (
        <div className="ask wide" role="group" aria-label={ask.ask}>
          <strong>{ask.ask}</strong>
          <button type="button" className="primary" disabled={busy} onClick={() => void start(ask.ticketKey)}>
            Yes, a ticket job on {ask.ticketKey}
          </button>
          <button type="button" disabled={busy} onClick={() => void start(null)}>
            No, plain words
          </button>
        </div>
      )}
      {error && <p className="error wide">{error}</p>}
    </form>
  );
}
