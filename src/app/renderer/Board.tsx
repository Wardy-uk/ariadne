// My agents: the one box, a line per project, the Waiting on you strip, and the board by stage.

import { useState } from 'react';
import type { Job } from '../../core/job.js';
import { itemTitle } from '../../core/title.js';
import type { AppState } from '../api.js';
import { type BoardView, type CardView, boardOf, formatDuration } from '../board.js';
import { servesLine } from '../goals.js';
import { BOX_MODE_LABELS, BOX_MODES, type BoxMode, type ModeStorage, NEW_REPO, loadMode, openingMode, repoOptions, saveMode, sendNewJob } from '../box.js';
import type { KnownRepo, TicketAsk } from '../request.js';
import { type AccountWait, accountWaits } from '../setup.js';
import { AddRepo } from './AddRepo.js';
import { ClearAllDone, ClearButton, ClearedList } from './ClearButton.js';
import { FeedbackReviewButton } from './Feedback.js';
import { JobId } from './JobId.js';
import { MergeControl } from './MergeControl.js';
import { ModelTagLine, RiskBadge } from './ModelTagLine.js';
import { Projects } from './Projects.js';
import { EMPTY_DRAFT, type NewRepoDraft, NewRepoFields, specOf } from './NewRepoFields.js';
import { NewProject } from './NewProject.js';
import { OpenProject } from './OpenProject.js';
import { QueuedStarts } from './QueuedStarts.js';
import { AccountButtons } from './Setup.js';
import { UpNextColumn } from './UpNextColumn.js';
import { WaitPanel } from './WaitPanel.js';
import { GitLoginTerminal } from './GitLoginTerminal.js';
import { useHostWindow } from './apiContext.js';

export function Board({
  state,
  now,
  open,
  openProject,
  reload,
  openSetup,
  storage = windowStorage,
}: {
  state: AppState;
  now: number;
  open: (jobId: string) => void;
  /** Opens a project's screen; with `newKeys`, its Add a job open on From Jira with those work items listed (ticked with `tick`). */
  openProject: (name: string, newKeys?: string[], tick?: boolean) => void;
  reload: () => void;
  /** Up next's Open Setup, while it waits on twg's account. */
  openSetup?: () => void;
  /** For tests; the window uses its localStorage. */
  storage?: () => ModeStorage | null;
}) {
  // The "PR opened" panels Nick has dismissed, kept while the window is open; each also goes 2 minutes after its PR opened.
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const board = boardOf(state.jobs, now, dismissed, state.banner?.runs ?? [], state.modelTags);
  // The box's tab lives here, so the project lines' "n more" can put it on Open project, saved as a tab click is.
  // With no repos yet (a new engineer), it opens on Add a repo, whatever was saved.
  const box = useBoxMode(storage, state);
  // A drop on a project line saves a new order; this redraws the box's Open project list (it reads the order as it draws).
  const [, setOrderTick] = useState(0);
  // A drop in the box's Open project list saves a new order; this redraws the project lines from it.
  const [linesTick, setLinesTick] = useState(0);
  return (
    <main className="page">
      <StartBox state={state} reload={reload} openProject={openProject} box={box} storage={storage} onReorder={() => setLinesTick((t) => t + 1)} />

      <Projects key={linesTick} state={state} openProject={openProject} showOpenProject={() => box.choose('open-project')} storage={storage} onReorder={() => setOrderTick((t) => t + 1)} />

      {state.feedback && <p className="notice feedback-line">{state.feedback}</p>}
      <FeedbackReviewButton count={state.feedbackToReview} />

      <WaitingOnYou
        waiting={board.waiting}
        accounts={accountWaits(state.setup)}
        repos={state.repos}
        open={open}
        dismiss={(id) => setDismissed((d) => new Set(d).add(id))}
      />

      <section aria-label="Board" className="board">
        <UpNextColumn
          state={state}
          {...(openSetup ? { openSetup } : {})}
          openProject={(name, keys) => openProject(name, keys, true)}
        />
        {board.columns.map((c) => (
          <div key={c.stage} className="column">
            <h2>
              {c.label} <span className="count">{c.cards.length}</span>
            </h2>
            {c.stage === 'queued' && <QueuedStarts queue={state.startQueue} />}
            {c.stage === 'done' && <ClearAllDone jobs={state.jobs} />}
            {c.cards.map((k) => (
              <JobCard key={k.id} card={k} state={state} done={c.stage === 'done'} open={open} />
            ))}
            {c.stage === 'done' && <ClearedList cleared={board.cleared} open={open} />}
          </div>
        ))}
      </section>
    </main>
  );
}

/**
 * Waiting on you: first Your sign-ins (`accounts`: a tool now signed in to another account than the confirmed one,
 * with Yes and Switch account), then one block per job, each with a panel per thing it waits on
 * (`boardOf(...).waiting`). Draws nothing when nothing waits. Exported for other hosts (NEURO's Agents page) as well as
 * the board; they may leave `accounts` out.
 */
export function WaitingOnYou({
  waiting,
  accounts = [],
  repos,
  open,
  dismiss,
}: {
  waiting: BoardView['waiting'];
  accounts?: AccountWait[];
  repos: KnownRepo[];
  open: (jobId: string) => void;
  /** Takes a "PR opened" panel away. */
  dismiss?: (jobId: string) => void;
}) {
  if (waiting.length === 0 && accounts.length === 0) return null;
  return (
    <section aria-labelledby="waiting-h" className="waiting">
      <h2 id="waiting-h">Waiting on you</h2>
      <div className="waiting-grid">
        {accounts.length > 0 && (
          <div className="waiting-item">
            <strong>Your sign-ins</strong>
            {accounts.map((a) => (
              <div key={a.tool} className="wait">
                <p>{a.line}</p>
                <div className="actions">
                  <AccountButtons tool={a.tool} id={a.id} />
                </div>
              </div>
            ))}
          </div>
        )}
        {/* One block per job: a job asking two things at once (two fetches in parallel) shows its request once. */}
        {waiting.map(({ job, items }) => (
          <div key={job.id} className="waiting-item">
            <button type="button" className="link" onClick={() => open(job.id)}>
              {itemTitle(job)}
            </button>
            <JobId id={job.id} />
            {items.map((item) => (
              <WaitPanel
                key={item.kind === 'approval' ? item.approval.id : item.kind}
                job={job}
                item={item}
                repos={repos}
                onOpen={() => open(job.id)}
                openJob={open}
                {...(dismiss ? { onDismiss: () => dismiss(job.id) } : {})}
              />
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * One job's card (`boardOf(...).columns[].cards`). Four lines at most, each cut with … : the title; repo, step and
 * time; the model it runs on; the wait. The id is in the tooltip. A Done card (`done`) carries Clear; an open PR's card
 * its Merge, found among `state.jobs`. Exported for other hosts as well as the board.
 */
export function JobCard({ card: k, state, done = false, open }: { card: CardView; state: Pick<AppState, 'jobs' | 'goals'>; done?: boolean; open: (jobId: string) => void }) {
  // The goals this job's planned job serves: one small line, only for a job that serves one.
  const serves = servesLine(state.goals?.serves[k.id]);
  return (
    <div className={`card ${k.state}`}>
      <button type="button" className="card-open" title={`${k.title}
Job ${k.id}`} onClick={() => open(k.id)}>
        <span className="card-line card-title">{k.title}</span>
        <span className="card-line card-meta">{[k.repo, k.now, formatDuration(k.inStageMs)].filter(Boolean).join(' · ')}</span>
        {k.model ? (
          <ModelTagLine tag={k.model} risk={k.risk ?? null} />
        ) : (
          k.risk && (
            <span className="card-line card-model muted">
              <RiskBadge risk={k.risk} />
            </span>
          )
        )}
        {serves && <span className="card-line card-serves">{serves}</span>}
        {k.partial && (
          <span className="card-line error" title={k.partial.title}>
            {k.partial.line}
          </span>
        )}
        {k.wait && <span className="card-line card-wait">{k.wait}</span>}
        {!k.wait && k.conflicts && k.conflicts.length > 0 && (
          <span className="card-line card-files">
            Conflicts: {k.conflicts.slice(0, 3).join(', ')}
            {k.conflicts.length > 3 ? ` +${k.conflicts.length - 3} more` : ''}
          </span>
        )}
      </button>
      {done && <ClearButton jobId={k.id} prOpen={k.prOpen} />}
      {k.merge && <CardMerge jobs={state.jobs} id={k.id} />}
    </div>
  );
}

/** A PR card's Merge, under its three lines, beside the card button (as Clear sits on a Done card). */
export function CardMerge({ jobs, id }: { jobs: Job[]; id: string }) {
  const job = jobs.find((j) => j.id === id);
  return job ? <MergeControl job={job} bringUpToDate compact /> : null;
}

/** The window's own storage, where the box's last mode is kept. Reaching it may throw; loadMode and saveMode catch that. */
const windowStorage = (): ModeStorage => window.localStorage;

type BoxState = Pick<AppState, 'repos' | 'reposError' | 'projects' | 'savedSearches'>;

/**
 * The box's tab: the one used last to begin with, or Add a repo while there are no repos (`openingMode`, from the
 * state it first draws; not saved, so the engineer's own choice comes back once there is a repo); choosing one (a
 * tab, or the project lines' "n more") saves it.
 */
export function useBoxMode(storage: () => ModeStorage | null, repos?: Pick<AppState, 'repos' | 'reposError'>): { mode: BoxMode; choose: (m: BoxMode) => void } {
  const [mode, setMode] = useState<BoxMode>(() => {
    const saved = loadMode(storage);
    return repos ? openingMode(saved, repos.repos.length, repos.reposError) : saved;
  });
  const choose = (m: BoxMode): void => {
    setMode(m);
    saveMode(storage, m);
  };
  return { mode, choose };
}

/**
 * The box: four tabs, New job (a ticket or plain words, in a repo), New project, Open project and Add a repo (clone a
 * repo, or add one already cloned). It opens on the
 * tab used last. Board passes its `box`, so it can choose the tab too; without one the box keeps its own. `storage`
 * is for tests; the window uses its localStorage.
 */
export function StartBox({
  state,
  reload,
  openProject,
  storage = windowStorage,
  box,
  onReorder,
}: {
  state: BoxState;
  reload: () => void;
  openProject: (name: string, newKeys?: string[]) => void;
  storage?: () => ModeStorage | null;
  box?: { mode: BoxMode; choose: (m: BoxMode) => void };
  /** Told after a drop in Open project has saved a new project order. */
  onReorder?: (() => void) | undefined;
}) {
  const own = useBoxMode(storage, state);
  const { mode, choose } = box ?? own;
  return (
    <section className="start" aria-label="Start">
      <div className="box-tabs" role="tablist" aria-label="What to start">
        {BOX_MODES.map((m) => (
          <button
            key={m}
            type="button"
            role="tab"
            id={`box-tab-${m}`}
            aria-selected={m === mode}
            aria-controls="box-panel"
            className={m === mode ? 'tab selected' : 'tab'}
            onClick={() => choose(m)}
          >
            {BOX_MODE_LABELS[m]}
          </button>
        ))}
      </div>
      <div id="box-panel" role="tabpanel" aria-labelledby={`box-tab-${mode}`}>
        {mode === 'new-job' ? (
          <NewJob state={state} reload={reload} />
        ) : mode === 'new-project' ? (
          <NewProject projects={state.projects.projects.map((p) => p.name)} />
        ) : mode === 'open-project' ? (
          <OpenProject projects={state.projects} found={state.savedSearches?.projects ?? {}} open={openProject} storage={storage} onReorder={onReorder} />
        ) : (
          <AddRepo inTab />
        )}
      </div>
    </section>
  );
}

/** New job: a ticket or plain words, the Repo list (with New repo…), and Start job. */
function NewJob({ state, reload }: { state: BoxState; reload: () => void }) {
  const window = useHostWindow();
  const [text, setText] = useState('');
  const [repo, setRepo] = useState('');
  const [draft, setDraft] = useState<NewRepoDraft>(EMPTY_DRAFT);
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<TicketAsk | null>(null);
  // Nick's answer to the ask, kept until the text changes: if the start then needs a repo, it doesn't ask again.
  const [answered, setAnswered] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  // Hard: build and fix on Opus, high. Off again after each start.
  const [hard, setHard] = useState(false);
  const newRepo = repo === NEW_REPO;
  const spec = newRepo ? specOf(draft) : null;

  /** `ticket`: left out, the text decides; the key or null answers "Is this work on ND-615?". */
  const start = async (ticket: string | null | undefined = answered): Promise<void> => {
    setAnswered(ticket);
    setBusy(true);
    setError(null);
    setAsk(null);
    const result = await sendNewJob(window.workLoop, { text, repo, spec, ticket, hard });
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
    setHard(false);
  };

  return (
    <form
      className="start-row"
      onSubmit={(e) => {
        e.preventDefault();
        void start();
      }}
    >
      <label className="field grow">
        <span>A ticket, or plain words</span>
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
          {repoOptions(state.repos).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <span>Run</span>
        <span className="fixed">On this laptop, now</span>
      </div>
      <label className="field hard" title="Build and fix run on Opus, high, whatever Options says for them">
        <span>Hard</span>
        <span className="fixed">
          <input type="checkbox" checked={hard} onChange={(e) => setHard(e.target.checked)} /> build and fix on Opus
        </span>
      </label>
      <button type="submit" className="primary" disabled={busy || !text.trim() || (newRepo && spec === null)}>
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
      {newRepo && <NewRepoFields draft={draft} set={setDraft} />}
      {error && (
        <p className="error wide" style={{ whiteSpace: 'pre-line' }}>
          {error} <GitLoginTerminal reason={error} path={repo} />
        </p>
      )}
      {state.reposError && <p className="error wide">{state.reposError}</p>}
    </form>
  );
}
