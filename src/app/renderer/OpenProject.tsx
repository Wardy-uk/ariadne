// The box's Open project: one row per project, with its goal, the phase it is on and that phase's progress, and
// whether keep going is on. Choosing one opens its project screen. Files that don't load are listed below.

import { projectRowOf } from '../box.js';
import type { ProjectsView } from '../../runner/projects.js';

export function OpenProject({ projects, open }: { projects: ProjectsView; open: (name: string) => void }) {
  return (
    <div className="start-row">
      {projects.projects.length === 0 ? (
        <p className="muted wide">No projects yet: start one from New project.</p>
      ) : (
        <ul className="project-list wide">
          {projects.projects.map((p) => {
            const row = projectRowOf(p);
            return (
              <li key={p.name}>
                <button type="button" className="project-row" onClick={() => open(p.name)}>
                  <strong>{row.name}</strong>
                  <span className="muted">{row.goal}</span>
                  <span>{row.phase}</span>
                  <span className={`badge ${p.keepGoing ? 'on' : ''}`}>{row.keepGoing}</span>
                </button>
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
