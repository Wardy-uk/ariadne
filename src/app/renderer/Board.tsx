// My agents: the one box, the Waiting on you strip, and the board by stage.

import { useState } from 'react';
import { displayTitle } from '../../core/title.js';
import type { AppState } from '../api.js';
import { boardOf, formatDuration } from '../board.js';
import type { TicketAsk } from '../request.js';
import { ClearAllDone, ClearButton, ClearedList } from './ClearButton.js';
import { JobId } from './JobId.js';
import { Projects } from './Projects.js';
import { EMPTY_DRAFT, type NewRepoDraft, NewRepoFields, specOf } from './NewRepoFields.js';
import { EMPTY_PLAN, type PlanPhaseDraft, PlanPhaseFields } from './PlanPhaseFields.js';
import { UpNextColumn } from './UpNextColumn.js';
import { WaitPanel } from './WaitPanel.js';

export function Board({ state, now, open, reload }: { state: AppState; now: number; open: (jobId: string) => void; reload: () => void }) {
  const board = boardOf(state.jobs, now);
  return (
    <main className="page">
      <StartBox state={state} reload={reload} />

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

      <Projects state={state} open={open} />

      <section aria-label="Board" className="board">
        <UpNextColumn state={state} />
        {board.columns.map((c) => (
          <div key={c.stage} className="column">
            <h2>
              {c.label} <span className="count">{c.cards.length}</span>
            </h2>
            {c.stage === 'done' && <ClearAllDone jobs={state.jobs} />}
            {/* Three lines at most, each cut with … : the title; repo, step and time; the wait. The id is in the tooltip. */}
            {c.cards.map((k) => (
              <div key={k.id} className={`card ${k.state}`}>
                <button type="button" className="card-open" title={`${k.title}
Job ${k.id}`} onClick={() => open(k.id)}>
                  <span className="card-line card-title">{k.title}</span>
                  <span className="card-line card-meta">{[k.repo, k.now, formatDuration(k.inStageMs)].filter(Boolean).join(' · ')}</span>
                  {k.wait && <span className="card-line card-wait">{k.wait}</span>}
                  {!k.wait && k.conflicts && k.conflicts.length > 0 && (
                    <span className="card-line card-files">
                      Conflicts: {k.conflicts.slice(0, 3).join(', ')}
                      {k.conflicts.length > 3 ? ` +${k.conflicts.length - 3} more` : ''}
                    </span>
                  )}
                </button>
                {c.stage === 'done' && <ClearButton jobId={k.id} prOpen={k.prOpen} />}
              </div>
            ))}
            {c.stage === 'done' && <ClearedList cleared={board.cleared} open={open} />}
          </div>
        ))}
      </section>
    </main>
  );
}

/** What the Repo list sends for "New repo…" and "Plan a phase…". A repo's path always has a slash, so it can't be these. */
const NEW_REPO = 'new-repo';
const PLAN_PHASE = 'plan-phase';

function StartBox({ state, reload }: { state: AppState; reload: () => void }) {
  const [text, setText] = useState('');
  const [repo, setRepo] = useState('');
  const [draft, setDraft] = useState<NewRepoDraft>(EMPTY_DRAFT);
  const [plan, setPlan] = useState<PlanPhaseDraft>(EMPTY_PLAN);
  const planPhase = repo === PLAN_PHASE;
  const planReady = plan.project.trim() !== '' && plan.brief.trim() !== '';
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<TicketAsk | null>(null);
  // Nick's answer to the ask, kept until the text changes: if the start then needs a repo, it doesn't ask again.
  const [answered, setAnswered] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const newRepo = repo === NEW_REPO;
  const spec = newRepo ? specOf(draft) : null;

  /** `ticket`: left out, the text decides; the key or null answers "Is this work on ND-615?". */
  const start = async (ticket: string | null | undefined = answered): Promise<void> => {
    setAnswered(ticket);
    setBusy(true);
    setError(null);
    setAsk(null);
    const result = planPhase
      ? await window.workLoop.startPlanPhase(plan.project, plan.brief, text)
      : newRepo
        ? spec
          ? await window.workLoop.startNewRepo(text, spec)
          : 'Fill in the new repo first.'
        : await window.workLoop.start(text, repo || null, ticket);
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
    setDraft(EMPTY_DRAFT);
    setPlan(EMPTY_PLAN);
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
      {/* A div, not a label: a button inside the label would also focus the select. */}
      <div className="field">
        <span>
          <label htmlFor="start-repo">Repo</label>{' '}
          <button type="button" className="link small" onClick={reload} title="Read repos.json again">
            refresh
          </button>
        </span>
        <select id="start-repo" value={repo} onChange={(e) => setRepo(e.target.value)}>
          <option value="">Named in the request</option>
          {state.repos.map((r) => (
            <option key={r.path} value={r.path}>
              {r.name}
            </option>
          ))}
          <option value={NEW_REPO}>New repo…</option>
          <option value={PLAN_PHASE}>Plan a phase…</option>
        </select>
      </div>
      <div className="field">
        <span>Run</span>
        <span className="fixed">On this laptop, now</span>
      </div>
      {/* Planning needs a project and a brief; the box's text is only a note to it. */}
      <button type="submit" className="primary" disabled={busy || (planPhase ? !planReady : !text.trim() || (newRepo && spec === null))}>
        {planPhase ? 'Plan the phase' : 'Start job'}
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
      {newRepo && <NewRepoFields draft={draft} set={setDraft} />}
      {planPhase && <PlanPhaseFields draft={plan} set={setPlan} projects={state.projects.projects.map((p) => p.name)} />}
      {error && <p className="error wide">{error}</p>}
      {state.reposError && <p className="error wide">{state.reposError}</p>}
    </form>
  );
}
