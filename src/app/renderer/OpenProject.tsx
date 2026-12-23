// The box's Open project: one row per project, with its goal, the phase it is on and that phase's progress, and
// whether keep going is on. Choosing one opens its project screen. A project whose kept Jira search has new matches
// says so beside it ("3 new feedback items"), opening the screen's From Jira with them listed. Files that don't load
// are listed below.

import { useState } from 'react';
import { type ModeStorage, loadProjectOrder, orderProjects, projectRowOf, reorderNames, saveProjectOrder } from '../box.js';
import { type NewItems, newItemsOf } from '../projectLine.js';
import type { ProjectsView } from '../../runner/projects.js';

/** The window's own storage, where the dragged project order is kept; reading it may throw, which loadProjectOrder catches. */
const windowStorage = (): ModeStorage => window.localStorage;

export function OpenProject({
  projects,
  found = {},
  open,
  storage = windowStorage,
  onReorder,
}: {
  projects: ProjectsView;
  /** Each project's kept search's new matches, by project name. */
  found?: Record<string, NewItems>;
  open: (name: string, newKeys?: string[]) => void;
  /** Where the project order the main screen's lines were dragged into is kept; for tests. */
  storage?: () => ModeStorage | null;
  /** Told after a drop has saved a new order, so the main screen's project lines can draw it too. */
  onReorder?: (() => void) | undefined;
}) {
  // Read as it draws, as before, so a drop on the main screen's lines shows here too; `redraw` shows this list's own drop.
  const [, redraw] = useState(0);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const ordered = orderProjects(projects.projects, loadProjectOrder(storage));
  // The main screen shows only the first three of this order, so dragging a project up here is how a hidden one gets there.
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
    redraw((n) => n + 1);
    onReorder?.();
  };
  return (
    <div className="start-row">
      {projects.projects.length === 0 ? (
        <p className="muted wide">No projects yet: start one from New project.</p>
      ) : (
        <ul className="project-list wide">
          {ordered.map((p) => {
            const row = projectRowOf(p);
            const fresh = newItemsOf(found[p.name]);
            return (
              <li
                key={p.name}
                className={`${dragging === p.name ? 'dragging' : ''}${over === p.name && dragging !== null && dragging !== p.name ? ' drop-before' : ''}`.trim() || undefined}
                draggable
                title="Drag to reorder"
                onDragStart={(e) => {
                  e.dataTransfer.setData('text/plain', p.name);
                  e.dataTransfer.effectAllowed = 'move';
                  // After the drag has begun: changing the page inside dragstart can make Chromium end the drag at once.
                  setTimeout(() => setDragging(p.name), 0);
                }}
                onDragEnd={() => {
                  setDragging(null);
                  setOver(null);
                }}
                onDragOver={(e) => {
                  if (dragging === null) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (over !== p.name) setOver(p.name);
                }}
                onDragLeave={() => setOver((o) => (o === p.name ? null : o))}
                onDrop={(e) => {
                  e.preventDefault();
                  drop(p.name);
                }}
              >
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
