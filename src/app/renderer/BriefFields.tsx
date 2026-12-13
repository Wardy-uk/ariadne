// A planning job's brief and note, shared by New project and the project screen's Plan the next phase: the brief's
// full path (typed, pasted, or picked with Browse…, which opens in the vault's Projects folder) and an optional note.

import type { BriefDraft } from '../box.js';
import { useHostWindow } from './apiContext.js';

export function BriefFields({ draft, set, id }: { draft: BriefDraft; set: (d: BriefDraft) => void; id: string }) {
  const window = useHostWindow();
  const change = (part: Partial<BriefDraft>): void => set({ ...draft, ...part });
  const browse = async (): Promise<void> => {
    const picked = await window.workLoop.pickBrief();
    // Cancelled: the field stays as it was.
    if (picked) change({ brief: picked });
  };
  return (
    <>
      {/* A div, not a label: a button inside the label would also focus the input. */}
      <div className="field grow">
        <span>
          <label htmlFor={`${id}-brief`}>Brief: the file's full path</label>
        </span>
        <div className="row">
          <input
            id={`${id}-brief`}
            value={draft.brief}
            onChange={(e) => change({ brief: e.target.value })}
            placeholder="C:\Users\…\Projects\…\the brief.md"
          />
          <button type="button" onClick={() => void browse()}>
            Browse…
          </button>
        </div>
      </div>
      <label className="field grow">
        <span>Note to the planner (optional)</span>
        <input id={`${id}-note`} value={draft.note} onChange={(e) => change({ note: e.target.value })} placeholder="Anything the brief doesn't say" />
      </label>
    </>
  );
}
