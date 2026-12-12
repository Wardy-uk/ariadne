// My agents: the one box, the Waiting on you strip, and the board by stage.

import { useState } from 'react';
import type { AppState } from '../api.js';
import { boardOf, formatDuration, jobTitle } from '../board.js';
import { JobId } from './JobId.js';
import { EMPTY_DRAFT, type NewRepoDraft, NewRepoFields, specOf } from './NewRepoFields.js';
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
                  {jobTitle(job)}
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
            {c.cards.map((k) => (
              <div key={k.id} className="card">
                <button type="button" className="card-open" onClick={() => open(k.id)}>
                  <span className="card-top">
                    <strong>{k.key}</strong>
                    <span>{formatDuration(k.inStageMs)}</span>
                  </span>
                  <span className="card-title">{k.title}</span>
                  <span className="card-now">{k.now}</span>
                  {k.badges.map((b) => (
                    <span key={b} className={b === 'Stopped' ? 'badge stopped' : 'badge'}>
                      {b}
                    </span>
                  ))}
                </button>
                <JobId id={k.id} />
              </div>
            ))}
          </div>
        ))}
      </section>
    </main>
  );
}

/** What the Repo list sends for "New repo…". A repo's path always has a slash, so it can't be this. */
const NEW_REPO = 'new-repo';

function StartBox({ state }: { state: AppState }) {
  const [text, setText] = useState('');
  const [repo, setRepo] = useState('');
  const [draft, setDraft] = useState<NewRepoDraft>(EMPTY_DRAFT);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const newRepo = repo === NEW_REPO;
  const spec = newRepo ? specOf(draft) : null;

  const start = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const why = newRepo ? (spec ? await window.workLoop.startNewRepo(text, spec) : 'Fill in the new repo first.') : await window.workLoop.start(text, repo || null);
    setBusy(false);
    if (why) {
      setError(why);
      return;
    }
    // A repo picked for one job must not carry over to the next.
    setText('');
    setRepo('');
    setDraft(EMPTY_DRAFT);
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
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Read ND-1244, find the problem and fix it" />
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
          <option value={NEW_REPO}>New repo…</option>
        </select>
      </label>
      <div className="field">
        <span>Run</span>
        <span className="fixed">On this laptop, now</span>
      </div>
      <button type="submit" className="primary" disabled={busy || !text.trim() || (newRepo && spec === null)}>
        Start job
      </button>
      {newRepo && <NewRepoFields draft={draft} set={setDraft} />}
      {error && <p className="error wide">{error}</p>}
    </form>
  );
}
