// The box's New project: a name no project has, a one-line goal, the first phase's brief and a note. Plan the first
// phase writes the project (no phases yet, keep going off) and starts its planning job; the list then waits at the
// plan gate on the job's card, as any planning job's does.

import { useState } from 'react';
import { projectNamed, takenName } from '../../core/project.js';
import { EMPTY_PROJECT, type NewProjectDraft, newProjectReady, sendNewProject } from '../box.js';
import { BriefFields } from './BriefFields.js';
import { useHostWindow } from './apiContext.js';

export function NewProject({ projects }: { projects: string[] }) {
  const window = useHostWindow();
  const [draft, setDraft] = useState<NewProjectDraft>(EMPTY_PROJECT);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const taken = projectNamed(draft.name, projects);

  const submit = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const said = await sendNewProject(window.workLoop, draft);
    setBusy(false);
    if (said) {
      setError(said);
      return;
    }
    setDraft(EMPTY_PROJECT);
  };

  return (
    <form
      className="start-row"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label className="field">
        <span>Name</span>
        <input id="new-project-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="ARIADNE" />
      </label>
      <label className="field grow">
        <span>Goal, in one line</span>
        <input id="new-project-goal" value={draft.goal} onChange={(e) => setDraft({ ...draft, goal: e.target.value })} placeholder="What the project is for" />
      </label>
      <BriefFields id="new-project" draft={draft} set={(d) => setDraft({ ...draft, ...d })} />
      <button type="submit" className="primary" disabled={busy || taken !== null || !newProjectReady(draft)}>
        Plan the first phase
      </button>
      <p className="muted small wide">
        A planning job reads the brief and writes the first phase's jobs. You approve the list, or send it back, before anything is added
        to the project. Keep going starts off.
      </p>
      {taken !== null && <p className="error wide">{takenName(taken)}</p>}
      {error && <p className="error wide">{error}</p>}
    </form>
  );
}
