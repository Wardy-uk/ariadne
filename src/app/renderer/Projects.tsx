// Projects. On the main screen, one compact line per project (`ProjectLines`): its name, phase and progress, what is
// running, how much waits on Nick, the next offered job with Start / Skip, and the keep going switch; at most three,
// then "n more", which opens the box's Open project. The full plan (`ProjectPhases`: each phase grouped by MoSCoW band,
// each planned job by its short title with the whole request behind a click, its rating tag, ▲ / ▼, and its actions;
// movable jobs drag) is drawn only on the project screen (`ProjectBlock`) and the Plans screen. An offered job has
// Start / Skip, as Up next offers a ticket; one still waiting on others has Start anyway; a Won't has Start only. Keep
// going only starts jobs: every gate after that stays on the job's own card.

import { budgetWords } from '../../core/budget.js';
import { type DragEvent, useState } from 'react';
import type { Moscow, PlanShape, PlannedView, ProjectMove, ProjectView } from '../../core/project.js';
import { MOSCOW_LABEL, MOSCOW_ORDER, doneCount, hideDone, phaseLine, progressLine, stepMove, stepTarget } from '../../core/project.js';
import { plannedLine, plannedTitle } from '../../core/title.js';
import type { AppState } from '../api.js';
import { COLUMNS, type ModelTag } from '../board.js';
import { type ModeStorage, hideDoneLabel, loadHideDone, loadProjectOrder, orderProjects, reorderNames, saveHideDone, saveProjectOrder } from '../box.js';
import { type ProjectLine, moreLabel, projectLinesOf, runningLabel, waitingLabel } from '../projectLine.js';
import { AddRepo } from './AddRepo.js';
import { ModelTagLine } from './ModelTagLine.js';
import { useHostWindow } from './apiContext.js';

/** The window's own storage, where Hide done and the dragged project order are kept. Reaching it may throw; loadHideDone and saveHideDone catch that. */
const windowStorage = (): ModeStorage => window.localStorage;

const KEEP_GOING_WHY = 'Start offered jobs by themselves, one per repo. Plan approval, PRs, merges, Jira writes and cards stay yours.';

type Act = (run: () => Promise<string | null>) => Promise<void>;

/** A button's busy flag and the last thing an action said back, for one block of controls. */
function useAct(): { busy: boolean; why: string | null; act: Act } {
  const [why, setWhy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act: Act = async (run) => {
    setBusy(true);
    setWhy(null);
    const said = await run();
    setBusy(false);
    if (said) setWhy(said);
  };
  return { busy, why, act };
}

/** The main screen's Projects: a line per project (three at most, then "n more"), and the files that don't load. */
export function Projects({
  state,
  openProject,
  showOpenProject,
  storage = windowStorage,
  onReorder,
}: {
  state: Pick<AppState, 'jobs' | 'projects' | 'savedSearches'>;
  openProject: (name: string, newKeys?: string[]) => void;
  showOpenProject: () => void;
  /** Where the dragged order is kept; for tests, the window uses its localStorage. */
  storage?: () => ModeStorage | null;
  /** Told after a drop has saved a new order, so the box's Open project list can draw it too. */
  onReorder?: () => void;
}) {
  const [saved, setSaved] = useState(() => loadProjectOrder(storage));
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const { projects, errors } = state.projects;
  if (projects.length === 0 && errors.length === 0) return null;
  const ordered = orderProjects(projects, saved);
  const { lines, more } = projectLinesOf(ordered, state.jobs, undefined, state.savedSearches?.projects ?? {});
  const drop = (target: string): void => {
    const from = dragging;
    setDragging(null);
    setOver(null);
    if (from === null || from === target) return;
    const names = reorderNames(
      ordered.map((p) => p.name),
      from,
      target,
    );
    saveProjectOrder(storage, names);
    setSaved(names);
    onReorder?.();
  };
  return (
    <section aria-labelledby="projects-h" className="projects">
      <h2 id="projects-h">Projects</h2>
      {lines.length > 0 && (
        <ul className="project-lines">
          {lines.map((line) => (
            <ProjectLineRow
              key={line.name}
              line={line}
              openProject={openProject}
              dragging={dragging === line.name}
              over={over === line.name && dragging !== null && dragging !== line.name}
              drag={{
                start: () => setDragging(line.name),
                end: () => {
                  setDragging(null);
                  setOver(null);
                },
                over: () => setOver(line.name),
                leave: () => setOver((o) => (o === line.name ? null : o)),
                drop: () => drop(line.name),
                active: dragging !== null,
              }}
            />
          ))}
        </ul>
      )}
      {more > 0 && (
        <button type="button" className="link project-more" onClick={showOpenProject}>
          {moreLabel(more)}
        </button>
      )}
      {errors.map((e) => (
        <p key={e.file} className="error">
          {e.file}: {e.reason}
        </p>
      ))}
    </section>
  );
}

/**
 * One project's line. The open button (name, phase, running, waiting) opens the project screen; Start, Skip and the
 * switch sit beside it, never inside it, so using them doesn't open anything.
 */
function ProjectLineRow({
  line,
  openProject,
  dragging,
  over,
  drag,
}: {
  line: ProjectLine;
  openProject: (name: string, newKeys?: string[]) => void;
  dragging: boolean;
  /** Another line is being dragged over this one: it will go before it. */
  over: boolean;
  drag: { start: () => void; end: () => void; over: () => void; leave: () => void; drop: () => void; active: boolean };
}) {
  const window = useHostWindow();
  const { busy, why, act } = useAct();
  const running = runningLabel(line.running);
  const waiting = waitingLabel(line.waiting);
  const next = line.next;
  const fresh = line.newItems;
  return (
    <li
      className={`project-line${dragging ? ' dragging' : ''}${over ? ' drop-before' : ''}`}
      draggable
      title="Drag to reorder"
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', line.name);
        e.dataTransfer.effectAllowed = 'move';
        // After the drag has begun: changing the page inside dragstart can make Chromium end the drag at once.
        setTimeout(drag.start, 0);
      }}
      onDragEnd={drag.end}
      onDragOver={(e) => {
        if (!drag.active) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (!over) drag.over();
      }}
      onDragLeave={drag.leave}
      onDrop={(e) => {
        e.preventDefault();
        drag.drop();
      }}
    >
      <button type="button" className="project-open" title={`Open ${line.name}`} onClick={() => openProject(line.name)}>
        <strong>{line.name}</strong>
        <span className="muted">{line.phase}</span>
        {running && <span>{running}</span>}
        {waiting && <span className="hot">{waiting}</span>}
        {line.partial !== undefined && <span className="error">{line.partial} partial</span>}
      </button>
      {fresh && (
        // Opens the project's Add a job on From Jira, these listed and none ticked: nothing is added until Nick ticks.
        <button type="button" className="link new-items" onClick={() => openProject(line.name, fresh.keys)}>
          {fresh.label}
        </button>
      )}
      {next && (
        <span className="project-next">
          <span className="muted">Next:</span>
          <span className="planned-id">{next.id}</span>
          {next.addRepo ? (
            // Add a repo is done on the project screen, where its clone URL is filled in.
            <button type="button" className="link" onClick={() => openProject(line.name)}>
              {next.title}
            </button>
          ) : (
            <>
              <span className="project-next-title">{next.title}</span>
              <button type="button" className="primary" disabled={busy} onClick={() => void act(() => window.workLoop.projectStart(line.name, next.id, false))}>
                Start
              </button>
              <button type="button" disabled={busy} onClick={() => void act(() => window.workLoop.projectSkip(line.name, next.id))}>
                Skip
              </button>
            </>
          )}
        </span>
      )}
      <label className="check" title={KEEP_GOING_WHY}>
        <input
          type="checkbox"
          checked={line.keepGoing}
          disabled={busy}
          onChange={(e) => void act(() => window.workLoop.projectKeepGoing(line.name, e.target.checked))}
        />{' '}
        Keep going
      </label>
      {why && <span className="error small">{why}</span>}
    </li>
  );
}

/** One project full size, on its project screen: its name, goal, phase line and switch, then the whole plan. */
export function ProjectBlock({ project, open, tags }: { project: ProjectView; open: (jobId: string) => void; tags?: Record<string, ModelTag> }) {
  const window = useHostWindow();
  const { busy, why, act } = useAct();
  return (
    <div className="project panel full">
      <div className="project-head">
        <div className="grow">
          <h1>{project.name}</h1>
          <p className="muted">{project.goal}</p>
          <p>{phaseLine(project)}</p>
          {project.budget && (
            <p className="muted small">
              Budget (set in {project.file}): {budgetWords(project.budget)}
            </p>
          )}
        </div>
        <label className="check" title={KEEP_GOING_WHY}>
          <input
            type="checkbox"
            checked={project.keepGoing}
            disabled={busy}
            onChange={(e) => void act(() => window.workLoop.projectKeepGoing(project.name, e.target.checked))}
          />{' '}
          Keep going: start offered jobs by themselves, one per repo
        </label>
      </div>
      {why && <p className="error">{why}</p>}
      <ProjectPhases project={project} open={open} {...(tags ? { tags } : {})} />
    </div>
  );
}

/** What the last move said, on its row: why it was refused, or a question with Yes (the same move, confirmed) and No. */
export interface MoveSaid {
  id: string;
  text: string;
  ask: ProjectMove | null;
}

/**
 * The whole plan: each phase with its progress, its jobs grouped by band (Must, Should, Could, then Won't, closed by
 * default), each planned job by its short title, its rating tag and its actions. A job that can move (not running,
 * merged or done elsewhere) can be dragged onto a row (it goes before it, taking its band) or a band's heading (the
 * band's end), in any phase, or stepped with ▲ / ▼; the tag changes its rating. Each is saved to the file at once, and
 * a refusal or a question shows on the job's row until the next action here.
 *
 * Hide done (shown only while something is done) leaves the merged rows out (`hideDone`); each phase's heading and
 * progress line stay as they are, band headings count the rows shown, and ▲ / ▼ step over the hidden rows
 * (`stepMove`). The choice is kept in the window's storage (`loadHideDone`), for every project.
 *
 * `tags` (`AppState.modelTags`): a started job's row shows the model it runs on, as its card does; none, none shown.
 */
export function ProjectPhases({
  project,
  open,
  tags = {},
  storage = windowStorage,
}: {
  project: ProjectView;
  open: (jobId: string) => void;
  tags?: Record<string, ModelTag>;
  storage?: () => ModeStorage | null;
}) {
  const window = useHostWindow();
  const { busy, why, act } = useAct();
  const [hidden, setHidden] = useState(() => loadHideDone(storage));
  const done = doneCount(project);
  const shown = hidden ? hideDone(project) : project;
  const [moving, setMoving] = useState(false);
  const [said, setSaid] = useState<MoveSaid | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const idle = !busy && !moving;

  const send = async (id: string, move: ProjectMove, confirmed = false): Promise<void> => {
    setSaid(null);
    setMoving(true);
    const answer = await window.workLoop.projectMove(project.name, id, move, confirmed);
    setMoving(false);
    if (answer === null) return;
    setSaid(typeof answer === 'string' ? { id, text: answer, ask: null } : { id, text: answer.ask, ask: move });
  };
  const actHere: Act = (run) => {
    setSaid(null);
    return act(run);
  };

  /** A drop target: a row (the dragged job goes before it) or a band's heading (`before` null: the band's end). */
  const dropOn = (phase: string, moscow: Moscow, before: string | null) => {
    const key = `${phase}\n${moscow}\n${before ?? ''}`;
    return {
      dropKey: key,
      onDragOver: (e: DragEvent) => {
        if (dragging === null) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (over !== key) setOver(key);
      },
      onDrop: (e: DragEvent) => {
        e.preventDefault();
        const id = dragging;
        setDragging(null);
        setOver(null);
        if (id !== null && id !== before) void send(id, { to: { phase, moscow, before } });
      },
    };
  };

  return (
    <div className="phases">
      {done > 0 && (
        <button
          type="button"
          className="link hide-done"
          aria-pressed={hidden}
          onClick={() => {
            saveHideDone(storage, !hidden);
            setHidden(!hidden);
          }}
        >
          {hideDoneLabel(hidden, done)}
        </button>
      )}
      {shown.phases.map((phase) => (
        <div key={phase.name} className="phase">
          <p className="phase-head">
            <strong>{phase.name}</strong> <span className="muted">{progressLine(phase.progress)}</span>
          </p>
          {MOSCOW_ORDER.map((band) => {
            const rows = phase.jobs.filter((j) => j.moscow === band);
            // An empty band shows only while a job is being dragged, so it can be dropped into.
            if (rows.length === 0 && dragging === null) return null;
            const { dropKey, ...head } = dropOn(phase.name, band, null);
            const headClass = `band-head${over === dropKey ? ' drop-over' : ''}`;
            const list = (
              <ul className="planned">
                {rows.map((j) => {
                  const { dropKey: rowKey, ...drop } = dropOn(phase.name, band, j.id);
                  const canMove = j.movable && idle;
                  return (
                    <li
                      key={j.id}
                      className={`planned-job ${j.state}${band === 'wont' ? ' wont' : ''}${over === rowKey ? ' drop-over' : ''}`}
                      draggable={canMove}
                      onDragStart={(e) => {
                        e.dataTransfer.setData('text/plain', j.id);
                        e.dataTransfer.effectAllowed = 'move';
                        // After the drag has begun: changing the page inside dragstart (the empty bands appearing)
                        // can make Chromium end the drag at once.
                        setTimeout(() => {
                          setSaid(null);
                          setDragging(j.id);
                        }, 0);
                      }}
                      onDragEnd={() => {
                        setDragging(null);
                        setOver(null);
                      }}
                      {...drop}
                    >
                      <MoveButtons
                        plan={shown}
                        job={j}
                        disabled={!canMove}
                        step={(dir) => {
                          const move = stepMove(shown, j.id, dir, hidden);
                          if (move !== null) void send(j.id, move);
                        }}
                      />
                      <span className="planned-id">{j.id}</span>
                      <MoscowTag job={j} choose={canMove ? (m) => void send(j.id, { rate: m }) : null} />
                      <div className="grow planned-text">
                        <PlannedText job={j} />
                        <span className="muted">· {j.repo}</span>
                        {j.jobId !== null && tags[j.jobId] && <ModelTagLine tag={tags[j.jobId] as ModelTag} className="planned-model" />}
                        {j.questions.length > 0 && j.state !== 'merged' && (
                          <span className="muted small" title={j.questions.join('\n')}>
                            · asks first: {j.questions.join(' / ')}
                          </span>
                        )}
                        {j.done !== null && <span className="muted small">· done: {j.done}</span>}
                        {/* Start on a busy repo queued it: what it waits for. A dropped start says why, until it is started again. */}
                        {j.queued && j.state !== 'running' && j.state !== 'merged' && <span className="queued-line small">· {j.queued.line}</span>}
                        {!j.queued && j.queueNote && <span className="muted small queue-note">· {j.queueNote}</span>}
                        {said?.id === j.id && (
                          <RowSaid
                            said={said}
                            yes={(move) => void send(j.id, move, true)}
                            no={() => setSaid(null)}
                          />
                        )}
                      </div>
                      <PlannedActions project={project.name} job={j} busy={!idle} act={actHere} open={open} />
                    </li>
                  );
                })}
              </ul>
            );
            if (band === 'wont') {
              // Won't is minimised: a closed band, opened by a click, closed again each time the screen opens. Its
              // heading is still a drop target while closed.
              return (
                <details key={band} className="band band-wont">
                  <summary className={headClass} {...head}>
                    {bandLabel(band, rows.length)}
                  </summary>
                  {list}
                </details>
              );
            }
            return (
              <div key={band} className={`band band-${band}`}>
                <p className={headClass} {...head}>
                  {bandLabel(band, rows.length)}
                </p>
                {list}
              </div>
            );
          })}
        </div>
      ))}
      {why && <p className="error">{why}</p>}
    </div>
  );
}

/** A band's heading: "Must · 3", "Won't · 2". */
export function bandLabel(band: Moscow, n: number): string {
  return `${MOSCOW_LABEL[band]} · ${n}`;
}

/**
 * ▲ / ▼: one place up or down among the rows drawn (`plan`), as a drag there would (`stepTarget`); off at the very top
 * or bottom, or with no row shown left to pass.
 */
function MoveButtons({ plan, job, disabled, step }: { plan: PlanShape; job: PlannedView; disabled: boolean; step: (dir: 'up' | 'down') => void }) {
  if (!job.movable) return <span className="planned-move" />;
  return (
    <span className="planned-move">
      {(['up', 'down'] as const).map((dir) => (
        <button
          key={dir}
          type="button"
          className="step-button"
          aria-label={`Move ${job.id} ${dir}`}
          title={`Move ${job.id} ${dir}`}
          disabled={disabled || stepTarget(plan, job.id, dir) === null}
          onClick={() => step(dir)}
        >
          {dir === 'up' ? '▲' : '▼'}
        </button>
      ))}
    </span>
  );
}

/**
 * A job's rating as a small coloured tag. On a job that can move, a click opens the four ratings to choose from; on a
 * running, merged or done-elsewhere job it is only shown.
 */
export function MoscowTag({ job, choose }: { job: Pick<PlannedView, 'id' | 'moscow'>; choose: ((m: Moscow) => void) | null }) {
  const [open, setOpen] = useState(false);
  const label = MOSCOW_LABEL[job.moscow];
  if (choose === null) return <span className={`moscow-tag ${job.moscow}`}>{label}</span>;
  return (
    <span className="moscow">
      <button
        type="button"
        className={`moscow-tag ${job.moscow}`}
        aria-expanded={open}
        title={`${job.id} is ${label}: click to change`}
        onClick={() => setOpen(!open)}
      >
        {label}
      </button>
      {open && (
        <span className="moscow-menu" role="group" aria-label={`Rate ${job.id}`}>
          {MOSCOW_ORDER.map((m) => (
            <button
              key={m}
              type="button"
              className={`moscow-tag ${m}`}
              aria-pressed={m === job.moscow}
              onClick={() => {
                setOpen(false);
                if (m !== job.moscow) choose(m);
              }}
            >
              {MOSCOW_LABEL[m]}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

/** A move's answer on its row: a refusal in red, or its question with Yes and No. */
export function RowSaid({ said, yes, no }: { said: MoveSaid; yes: (move: ProjectMove) => void; no: () => void }) {
  const ask = said.ask;
  if (ask === null) return <span className="error small row-said">{said.text}</span>;
  return (
    <span className="row-said row-ask">
      <span>{said.text}</span>
      <button type="button" className="primary" onClick={() => yes(ask)}>
        Yes
      </button>
      <button type="button" onClick={no}>
        No
      </button>
    </span>
  );
}

/**
 * A planned job's summary: its request's first line (`plannedLine`), which the row cuts to the width it has. When the
 * request is more than a short title, the whole request opens under it with a click; a request already short enough is
 * just its text.
 */
export function PlannedText({ job }: { job: Pick<PlannedView, 'request' | 'repo' | 'kind'> }) {
  const title = plannedTitle(job);
  const whole = job.kind === 'add-repo' ? title : job.request.replace(/\s+/g, ' ').trim();
  if (title === whole) return <span className="planned-title">{title}</span>;
  return (
    <details className="planned-request">
      <summary className="planned-title">{plannedLine(job)}</summary>
      <p className="request">{job.request.trim()}</p>
    </details>
  );
}

const STAGE_LABEL = new Map(COLUMNS.map((c) => [c.stage, c.label]));

function PlannedActions({
  project,
  job,
  busy,
  act,
  open,
}: {
  project: string;
  job: PlannedView;
  busy: boolean;
  act: Act;
  open: (jobId: string) => void;
}) {
  const window = useHostWindow();
  const start = (anyway: boolean): Promise<void> => act(() => window.workLoop.projectStart(project, job.id, anyway));
  const jobLink = job.jobId && (
    <button type="button" className="link" onClick={() => open(job.jobId ?? '')}>
      {job.state === 'partial' ? 'Partial' : job.state === 'merged' ? 'merged' : job.state === 'ended' ? 'ended' : (STAGE_LABEL.get(job.jobStage ?? 'queued') ?? 'running')}
    </button>
  );
  if (job.problem) return <span className="error small">{job.problem}</span>;
  // Done outside the project: nothing to start.
  if (job.done !== null) return <span className="badge">merged</span>;
  // Adding a repo is Nick's, through Add a repo, never a job: merged once repos.json has it.
  if (job.kind === 'add-repo') {
    if (job.state === 'merged') return <span className="badge">added</span>;
    if (job.state === 'waiting') return <span className="muted small">waits on {job.waitsOn.join(', ')}</span>;
    return (
      <span className="planned-actions">
        <span className="badge">offered</span>
        <AddRepo initialUrl={job.cloneUrl ?? ''} />
      </span>
    );
  }
  // Queued behind a busy repo: no Start or Skip. Take it off the queue; a start that waits on a dependency may still be
  // made Start anyway (it stays queued, and then runs when the repo frees).
  if (job.queued && job.state !== 'running' && job.state !== 'merged') {
    return (
      <span className="planned-actions">
        <span className="badge">queued</span>
        {job.state === 'waiting' && !job.queued.anyway && (
          <button type="button" disabled={busy} onClick={() => void start(true)}>
            Start anyway
          </button>
        )}
        <button type="button" disabled={busy} onClick={() => void act(() => window.workLoop.projectUnqueue?.(project, job.id) ?? Promise.resolve(null))}>
          Take it off the queue
        </button>
      </span>
    );
  }
  return (
    <span className="planned-actions">
      {job.error && <span className="error small">Start failed: {job.error}</span>}
      {/* A Won't is never offered, so it has no badge and no Skip, but Nick may still start it by hand. */}
      {job.state === 'offered' && job.moscow === 'wont' && (
        <button type="button" disabled={busy} onClick={() => void start(false)}>
          Start
        </button>
      )}
      {job.state === 'offered' && job.moscow !== 'wont' && (
        <>
          <span className="badge">offered</span>
          <button type="button" className="primary" disabled={busy} onClick={() => void start(false)}>
            Start
          </button>
          <button type="button" disabled={busy} onClick={() => void act(() => window.workLoop.projectSkip(project, job.id))}>
            Skip
          </button>
        </>
      )}
      {job.state === 'waiting' && (
        <>
          <span className="muted small">
            waits on {job.waitsOn.join(', ')}
            {job.waitsOnPartial ? ` (${job.waitsOnPartial.join(', ')} is Partial: add its follow-up or accept it first)` : ''}
          </span>
          <button type="button" disabled={busy} onClick={() => void start(true)}>
            Start anyway
          </button>
        </>
      )}
      {job.state === 'planned' && (
        <>
          <span className="muted small">{job.skipped ? 'skipped for now' : 'planned'}</span>
          <button type="button" disabled={busy} onClick={() => void start(false)}>
            Start
          </button>
        </>
      )}
      {(job.state === 'running' || job.state === 'merged' || job.state === 'partial') && jobLink}
      {job.state === 'partial' && <span className="error small">Partial: add a follow-up or accept it as complete</span>}
      {job.oversize && <span className="muted small planned-oversize">{job.oversize}</span>}
      {/* An answer Nick approved by answering every question: done as a merge is, and what he decided is kept in the row. */}
      {job.approved && <span className="badge approved">approved</span>}
      {job.decided && (
        <details className="planned-decided">
          <summary>What was decided ({job.decided.length})</summary>
          <ol>
            {job.decided.map((d, i) => (
              <li key={i}>
                {d.question} <strong>{d.answer}</strong>
              </li>
            ))}
          </ol>
        </details>
      )}
      {job.state === 'ended' && (
        <>
          {jobLink}
          {job.endedReason && <span className="muted small">{job.endedReason}</span>}
          {/* Still waiting on others, it starts again only anyway, and says so. */}
          <button type="button" disabled={busy} onClick={() => void start(job.waitsOn.length > 0)}>
            {job.waitsOn.length > 0 ? 'Start again anyway' : 'Start again'}
          </button>
        </>
      )}
    </span>
  );
}
