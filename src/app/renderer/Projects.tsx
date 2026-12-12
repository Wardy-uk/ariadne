// Projects: one block per project in <data>/projects/, with its goal, its keep going switch, each phase's progress,
// and its planned jobs. An offered job has Start / Skip, as Up next offers a ticket; one still waiting on others has
// Start anyway. Keep going only starts jobs: every gate after that stays on the job's own card.

import { useState } from 'react';
import type { PlannedView, ProjectView } from '../../core/project.js';
import { NO_PHASE_YET, phaseLine, progressLine } from '../../core/project.js';
import type { AppState } from '../api.js';
import { COLUMNS } from '../board.js';
import { AddRepo } from './AddRepo.js';

export function Projects({ state, open }: { state: AppState; open: (jobId: string) => void }) {
  const { projects, errors } = state.projects;
  if (projects.length === 0 && errors.length === 0) return null;
  return (
    <section aria-labelledby="projects-h" className="projects">
      <h2 id="projects-h">Projects</h2>
      {projects.map((p) => (
        <ProjectBlock key={p.name} project={p} open={open} />
      ))}
      {errors.map((e) => (
        <p key={e.file} className="error">
          {e.file}: {e.reason}
        </p>
      ))}
    </section>
  );
}

/** One project: the board's Projects section, and full size (`full`, its name as the heading) on its project screen. */
export function ProjectBlock({ project, open, full = false }: { project: ProjectView; open: (jobId: string) => void; full?: boolean }) {
  const [why, setWhy] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const act = async (run: () => Promise<string | null>): Promise<void> => {
    setBusy(true);
    setWhy(null);
    const said = await run();
    setBusy(false);
    if (said) setWhy(said);
  };

  return (
    <div className={full ? 'project panel full' : 'project panel'}>
      <div className="project-head">
        <div className="grow">
          {full ? <h1>{project.name}</h1> : <h3>{project.name}</h3>}
          <p className="muted">{project.goal}</p>
          {full && <p>{phaseLine(project)}</p>}
        </div>
        <label className="check" title="Start offered jobs by themselves, one per repo. Plan approval, PRs, merges, Jira writes and cards stay yours.">
          <input
            type="checkbox"
            checked={project.keepGoing}
            disabled={busy}
            onChange={(e) => void act(() => window.workLoop.projectKeepGoing(project.name, e.target.checked))}
          />{' '}
          Keep going: start offered jobs by themselves, one per repo
        </label>
      </div>
      {project.phases.length === 0 && !full && <p className="muted">{NO_PHASE_YET}</p>}
      {project.phases.map((phase) => (
        <div key={phase.name} className="phase">
          <p className="phase-head">
            <strong>{phase.name}</strong> <span className="muted">{progressLine(phase.progress)}</span>
          </p>
          <ul className="planned">
            {phase.jobs.map((j) => (
              <li key={j.id} className={`planned-job ${j.state}`}>
                <span className="planned-id">{j.id}</span>
                <span className="grow">
                  {j.kind === 'add-repo' ? `Add ${j.repo}` : j.request} <span className="muted">· {j.repo}</span>
                  {j.questions.length > 0 && j.state !== 'merged' && (
                    <span className="muted small" title={j.questions.join('\n')}>
                      {' '}
                      · asks first: {j.questions.join(' / ')}
                    </span>
                  )}
                  {j.done !== null && <span className="muted small"> · done: {j.done}</span>}
                </span>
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
  act: (run: () => Promise<string | null>) => Promise<void>;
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
