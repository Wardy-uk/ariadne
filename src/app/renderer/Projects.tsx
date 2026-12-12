// Projects. On the main screen, one compact line per project (`ProjectLines`): its name, phase and progress, what is
// running, how much waits on Nick, the next offered job with Start / Skip, and the keep going switch; at most three,
// then "n more", which opens the box's Open project. The full plan (`ProjectPhases`: each phase, each planned job by
// its short title with the whole request behind a click, and its actions) is drawn only on the project screen
// (`ProjectBlock`) and the Plans screen. An offered job has Start / Skip, as Up next offers a ticket; one still waiting
// on others has Start anyway. Keep going only starts jobs: every gate after that stays on the job's own card.

import { useState } from 'react';
import type { PlannedView, ProjectView } from '../../core/project.js';
import { phaseLine, progressLine } from '../../core/project.js';
import { plannedTitle } from '../../core/title.js';
import type { AppState } from '../api.js';
import { COLUMNS } from '../board.js';
import { type ProjectLine, moreLabel, projectLinesOf, runningLabel, waitingLabel } from '../projectLine.js';
import { AddRepo } from './AddRepo.js';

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
}: {
  state: Pick<AppState, 'jobs' | 'projects'>;
  openProject: (name: string) => void;
  showOpenProject: () => void;
}) {
  const { projects, errors } = state.projects;
  if (projects.length === 0 && errors.length === 0) return null;
  const { lines, more } = projectLinesOf(projects, state.jobs);
  return (
    <section aria-labelledby="projects-h" className="projects">
      <h2 id="projects-h">Projects</h2>
      {lines.length > 0 && (
        <ul className="project-lines">
          {lines.map((line) => (
            <ProjectLineRow key={line.name} line={line} openProject={openProject} />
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
function ProjectLineRow({ line, openProject }: { line: ProjectLine; openProject: (name: string) => void }) {
  const { busy, why, act } = useAct();
  const running = runningLabel(line.running);
  const waiting = waitingLabel(line.waiting);
  const next = line.next;
  return (
    <li className="project-line">
      <button type="button" className="project-open" title={`Open ${line.name}`} onClick={() => openProject(line.name)}>
        <strong>{line.name}</strong>
        <span className="muted">{line.phase}</span>
        {running && <span>{running}</span>}
        {waiting && <span className="hot">{waiting}</span>}
      </button>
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
export function ProjectBlock({ project, open }: { project: ProjectView; open: (jobId: string) => void }) {
  const { busy, why, act } = useAct();
  return (
    <div className="project panel full">
      <div className="project-head">
        <div className="grow">
          <h1>{project.name}</h1>
          <p className="muted">{project.goal}</p>
          <p>{phaseLine(project)}</p>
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
      <ProjectPhases project={project} open={open} />
    </div>
  );
}

/** The whole plan: each phase with its progress, each planned job by its short title, and its actions. */
export function ProjectPhases({ project, open }: { project: ProjectView; open: (jobId: string) => void }) {
  const { busy, why, act } = useAct();
  return (
    <div className="phases">
      {project.phases.map((phase) => (
        <div key={phase.name} className="phase">
          <p className="phase-head">
            <strong>{phase.name}</strong> <span className="muted">{progressLine(phase.progress)}</span>
          </p>
          <ul className="planned">
            {phase.jobs.map((j) => (
              <li key={j.id} className={`planned-job ${j.state}`}>
                <span className="planned-id">{j.id}</span>
                <div className="grow planned-text">
                  <PlannedText job={j} />
                  <span className="muted">· {j.repo}</span>
                  {j.questions.length > 0 && j.state !== 'merged' && (
                    <span className="muted small" title={j.questions.join('\n')}>
                      · asks first: {j.questions.join(' / ')}
                    </span>
                  )}
                  {j.done !== null && <span className="muted small">· done: {j.done}</span>}
                </div>
                <PlannedActions project={project.name} job={j} busy={busy} act={act} open={open} />
              </li>
            ))}
          </ul>
        </div>
      ))}
      {why && <p className="error">{why}</p>}
    </div>
  );
}

/**
 * A planned job's short title (`plannedTitle`). When that isn't the whole request, the request opens under it with a
 * click; a request already short enough is just its text.
 */
export function PlannedText({ job }: { job: Pick<PlannedView, 'request' | 'repo' | 'kind'> }) {
  const title = plannedTitle(job);
  const whole = job.kind === 'add-repo' ? title : job.request.replace(/\s+/g, ' ').trim();
  if (title === whole) return <span className="planned-title">{title}</span>;
  return (
    <details className="planned-request">
      <summary className="planned-title">{title}</summary>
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
  const start = (anyway: boolean): Promise<void> => act(() => window.workLoop.projectStart(project, job.id, anyway));
  const jobLink = job.jobId && (
    <button type="button" className="link" onClick={() => open(job.jobId ?? '')}>
      {job.state === 'merged' ? 'merged' : job.state === 'ended' ? 'ended' : (STAGE_LABEL.get(job.jobStage ?? 'queued') ?? 'running')}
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
  return (
    <span className="planned-actions">
      {job.error && <span className="error small">Start failed: {job.error}</span>}
      {job.state === 'offered' && (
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
          <span className="muted small">waits on {job.waitsOn.join(', ')}</span>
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
      {(job.state === 'running' || job.state === 'merged') && jobLink}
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
