// Plans, from the header: every project's plan on one page, a group per project in the order the projects come. Each
// group starts closed (its heading: the name, the phase line and keep going), so the page is short until Nick opens
// one; open, it is the project screen's plan (`ProjectPhases`), with a link to that project's screen. Nothing is
// remembered: the groups close again once he leaves. Files that don't load are listed, as Open project lists them.

import { phaseLine } from '../../core/project.js';
import type { ProjectsView } from '../../runner/projects.js';
import type { ModelTag } from '../board.js';
import { ProjectPhases } from './Projects.js';

export function Plans({
  projects,
  open,
  openProject,
  tags,
}: {
  projects: ProjectsView;
  open: (jobId: string) => void;
  openProject: (name: string) => void;
  /** `AppState.modelTags`: each started job's model, beside its row. */
  tags?: Record<string, ModelTag>;
}) {
  return (
    <main className="page plans">
      <h1>Plans</h1>
      {projects.projects.length === 0 ? (
        <p className="muted">No projects yet: start one from New project.</p>
      ) : (
        projects.projects.map((p) => (
          <details key={p.name} className="plan-group">
            <summary>
              <strong>{p.name}</strong>
              <span className="muted">{phaseLine(p)}</span>
              <span className={`badge ${p.keepGoing ? 'on' : ''}`}>{p.keepGoing ? 'keep going on' : 'keep going off'}</span>
              <button
                type="button"
                className="link"
                onClick={(e) => {
                  // Inside the heading: open the screen, without also opening or closing the group.
                  e.preventDefault();
                  openProject(p.name);
                }}
              >
                Open project screen
              </button>
            </summary>
            <ProjectPhases project={p} open={open} {...(tags ? { tags } : {})} />
          </details>
        ))
      )}
      {projects.errors.map((e) => (
        <p key={e.file} className="error">
          {e.file}: {e.reason}
        </p>
      ))}
    </main>
  );
}
