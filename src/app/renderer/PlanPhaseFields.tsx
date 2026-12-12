// "Plan a phase…" in the box's Repo list: the project (one of the projects, or a new name) and the brief's full path.
// The box's text is optional: a note to the planner. The planning job reads; Nick approves its list at a gate.

export interface PlanPhaseDraft {
  project: string;
  brief: string;
}

export const EMPTY_PLAN: PlanPhaseDraft = { project: '', brief: '' };

export function PlanPhaseFields({ draft, set, projects }: { draft: PlanPhaseDraft; set: (d: PlanPhaseDraft) => void; projects: string[] }) {
  const change = (part: Partial<PlanPhaseDraft>): void => set({ ...draft, ...part });
  return (
    <div className="wide row new-repo">
      <label className="field">
        <span>Project: one of yours, or a new name</span>
        <input value={draft.project} list="plan-projects" onChange={(e) => change({ project: e.target.value })} placeholder="ARIADNE" />
        <datalist id="plan-projects">
          {projects.map((p) => (
            <option key={p} value={p} />
          ))}
        </datalist>
      </label>
      <label className="field grow">
        <span>Brief: the note or file's full path</span>
        <input
          value={draft.brief}
          onChange={(e) => change({ brief: e.target.value })}
          placeholder="C:\Users\…\Projects\…\the brief.md"
        />
      </label>
      <p className="muted small wide">
        A planning job reads the brief and writes the phase's jobs. You approve the list, or send it back, before anything is added to the
        project. The box's text, if any, goes to the planner as a note.
      </p>
    </div>
  );
}
