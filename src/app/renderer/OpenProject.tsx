// The box's Open project: one row per project, with its goal, the phase it is on and that phase's progress, and
// whether keep going is on. Choosing one opens its project screen. A project whose kept Jira search has new matches
// says so beside it ("3 new feedback items"), opening the screen's From Jira with them listed. Files that don't load
// are listed below.

import { projectRowOf } from '../box.js';
import { type NewItems, newItemsOf } from '../projectLine.js';
import type { ProjectsView } from '../../runner/projects.js';

export function OpenProject({
  projects,
  found = {},
  open,
}: {
  projects: ProjectsView;
  /** Each project's kept search's new matches, by project name. */
  found?: Record<string, NewItems>;
  open: (name: string, newKeys?: string[]) => void;
}) {
  return (
    <div className="start-row">
      {projects.projects.length === 0 ? (
        <p className="muted wide">No projects yet: start one from New project.</p>
      ) : (
        <ul className="project-list wide">
          {projects.projects.map((p) => {
            const row = projectRowOf(p);
            const fresh = newItemsOf(found[p.name]);
            return (
              <li key={p.name}>
                <button type="button" className="project-row" onClick={() => open(p.name)}>
                  <strong>{row.name}</strong>
                  <span className="muted">{row.goal}</span>
                  <span>{row.phase}</span>
                  <span className={`badge ${p.keepGoing ? 'on' : ''}`}>{row.keepGoing}</span>
                </button>
                {fresh && (
                  <button type="button" className="link new-items" onClick={() => open(p.name, fresh.keys)}>
                    {fresh.label}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {projects.errors.map((e) => (
        <p key={e.file} className="error wide">
          {e.file}: {e.reason}
        </p>
      ))}
    </div>
  );
}
