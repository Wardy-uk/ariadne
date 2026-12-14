// One project's screen, from Open project, the main screen's project line or the Plans screen: the project block full
// size (phases, planned jobs by short title with their actions, the keep going switch), then Add a job (by hand or
// from Jira), then Plan the next phase. With a phase still unfinished or a planning job still open, it says so first,
// and planning another takes a second, deliberate click.

import { useEffect, useState } from 'react';
import type { Job } from '../../core/job.js';
import { type ProjectView, beforePlanning } from '../../core/project.js';
import { displayTitle } from '../../core/title.js';
import type { ModelTag } from '../board.js';
import { type BriefDraft, EMPTY_BRIEF, planNextButton, planNextReady, sendPlanNext } from '../box.js';
import type { KnownRepo } from '../request.js';
import { AddJob } from './AddJob.js';
import { BriefFields } from './BriefFields.js';
import { ProjectBlock } from './Projects.js';
import { useHostWindow } from './apiContext.js';

export function ProjectScreen({
  project,
  jobs,
  open,
  back,
  projects = [project],
  repos = [],
  newKeys = null,
  tickKeys = false,
  hold = null,
  tags,
}: {
  project: ProjectView;
  jobs: Job[];
  open: (jobId: string) => void;
  back: () => void;
  /** Every project, for Add a job's "already in" check. */
  projects?: ProjectView[];
  repos?: KnownRepo[];
  /** Opened from "3 new feedback items": Add a job opens on From Jira with these listed. */
  newKeys?: string[] | null;
  /** Opened by Up next's Add to project: those keys come ticked. */
  tickKeys?: boolean;
  /** Why Jira isn't read now, or null. */
  hold?: string | null;
  /** `AppState.modelTags`: each started job's model, beside its row. */
  tags?: Record<string, ModelTag>;
}) {
  const window = useHostWindow();
  const [adding, setAdding] = useState(newKeys !== null);
  // Opening the screen reads the kept searches again (unless read in the last minute), so the count is fresh. Once
  // per project opened: `window` is a new object each draw.
  const name = project.name;
  useEffect(() => {
    void window.workLoop.savedSearchesRefresh().catch(() => {});
  }, [name]);
  return (
    <main className="page">
      <header className="job-head">
        <button type="button" className="link" onClick={back}>
          ← My agents
        </button>
      </header>
      <ProjectBlock project={project} open={open} {...(tags ? { tags } : {})} />
      {adding ? (
        <AddJob key={(newKeys ?? []).join(' ')} project={project} projects={projects} repos={repos} initialKeys={newKeys} tickInitial={tickKeys} hold={hold} close={() => setAdding(false)} />
      ) : (
        <p>
          <button type="button" onClick={() => setAdding(true)}>
            Add a job
          </button>
        </p>
      )}
      <PlanNextPhase project={project} jobs={jobs} />
    </main>
  );
}

export function PlanNextPhase({ project, jobs }: { project: ProjectView; jobs: Job[] }) {
  const window = useHostWindow();
  const [draft, setDraft] = useState<BriefDraft>(EMPTY_BRIEF);
  const [armed, setArmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lines = beforePlanning(project, jobs, displayTitle);
  const button = planNextButton(lines, armed);

  const submit = async (): Promise<void> => {
    if (!button.go) {
      setArmed(true);
      return;
    }
    setBusy(true);
    setError(null);
    const said = await sendPlanNext(window.workLoop, project.name, draft);
    setBusy(false);
    if (said) {
      setError(said);
      return;
    }
    setDraft(EMPTY_BRIEF);
    setArmed(false);
  };

  return (
    <section aria-labelledby="plan-next-h" className="panel plan-next">
      <h2 id="plan-next-h">Plan the next phase</h2>
      <form
        className="start-row"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <BriefFields id="plan-next" draft={draft} set={setDraft} />
        {lines.length > 0 && (
          <div className="ask wide" role="note">
            {lines.map((l) => (
              <strong key={l}>{l}</strong>
            ))}
            {armed && <span>Choose Plan another anyway to plan one now.</span>}
          </div>
        )}
        <button type="submit" className="primary" disabled={busy || !planNextReady(draft)}>
          {button.label}
        </button>
        {error && <p className="error wide">{error}</p>}
      </form>
    </section>
  );
}
