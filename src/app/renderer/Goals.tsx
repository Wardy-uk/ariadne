// Goals, from the header: one row per goal in rank order (drag a row to re-rank), its progress, the next job, what waits
// on you and the longest chain left; "All merged: confirm?" once every job on its route has merged. Under the rows,
// note problems and the goals folder field. Everything is drawn from `AppState.goals` (src/app/goals.ts); the calls go to
// the main process, whose only writes are `_index.md` (rank, confirm) and settings.json (the folder).

import { useEffect, useState } from 'react';
import {
  ALL_MERGED_CONFIRM,
  GOALS_DOC,
  GOALS_DOC_URL,
  type GoalRow,
  type GoalsPanel,
  chainLine,
  confirmCall,
  mergedLine,
  nextLine,
  rankCall,
  setDirCall,
  waitingLine,
} from '../goals.js';
import { useApi } from './apiContext.js';

export function Goals({ panel, openGoal }: { panel: GoalsPanel; openGoal: (id: string) => void }) {
  const api = useApi();
  const ids = panel.rows.map((r) => r.id);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  // What the last drag or Confirm said when it was refused.
  const [said, setSaid] = useState<string | null>(null);

  const drop = (to: number): void => {
    const from = dragFrom;
    setDragFrom(null);
    setOver(null);
    if (from !== null) void rankCall(api, ids, from, to).then(setSaid);
  };

  return (
    <main className="page goals">
      <h1>Goals</h1>
      <p className="muted">
        An outcome that points at planned jobs in any project. Drag a goal to rank it: keep going starts the jobs of the best-ranked goal first.
      </p>
      {panel.rows.length === 0 ? (
        <div className="panel goals-empty">
          <p>
            No goals yet. Put goal notes in <code>{panel.dir}</code>.
          </p>
          <p>
            <button type="button" className="link" onClick={() => void api.openPr(GOALS_DOC_URL)}>
              How to write a goal ({GOALS_DOC})
            </button>
          </p>
        </div>
      ) : (
        <ol className="goal-list">
          {panel.rows.map((row, i) => (
            <li
              key={row.id}
              className={`goal-row ${row.state}${over === i && dragFrom !== null && dragFrom !== i ? ' drop-over' : ''}`}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData('text/plain', row.id);
                e.dataTransfer.effectAllowed = 'move';
                setDragFrom(i);
              }}
              onDragOver={(e) => {
                if (dragFrom === null) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (over !== i) setOver(i);
              }}
              onDrop={(e) => {
                e.preventDefault();
                drop(i);
              }}
              onDragEnd={() => {
                setDragFrom(null);
                setOver(null);
              }}
            >
              <span className="goal-handle" aria-hidden="true" title="Drag to re-rank">
                ⠿
              </span>
              <div className="grow">
                <GoalRowBody row={row} openGoal={openGoal} said={setSaid} />
              </div>
            </li>
          ))}
        </ol>
      )}
      {said && <p className="error">{said}</p>}
      {panel.errors.map((e) => (
        <p key={e} className="error">
          {e}
        </p>
      ))}
      {panel.unknownInIndex.map((id) => (
        <p key={id} className="error">
          _index.md lists {id}, which has no note
        </p>
      ))}
      {panel.note && <p className="error">{panel.note}</p>}
      <GoalsDirField dir={panel.dir} defaultDir={panel.defaultDir} />
    </main>
  );
}

function GoalRowBody({ row, openGoal, said }: { row: GoalRow; openGoal: (id: string) => void; said: (why: string | null) => void }) {
  const api = useApi();
  const next = nextLine(row);
  return (
    <>
      <p className="goal-title">
        <button type="button" className="link goal-name" onClick={() => openGoal(row.id)}>
          {row.name}
        </button>
        {row.confirmed && <span className="badge on">confirmed</span>}
      </p>
      <p className="goal-progress">
        <progress className="goal-bar" max={100} value={row.percent} aria-label={mergedLine(row)} />
        <span>{mergedLine(row)}</span>
      </p>
      <p className="muted goal-facts">
        {[...(next ? [next] : []), waitingLine(row), chainLine(row)].map((part, i) => (
          <span key={part}>{i > 0 ? ` · ${part}` : part}</span>
        ))}
      </p>
      {row.missing.length > 0 && <p className="error">Missing: {row.missing.join(', ')}</p>}
      {row.confirmable && (
        <p className="goal-confirm">
          <strong>{ALL_MERGED_CONFIRM}</strong>{' '}
          <button type="button" className="primary" onClick={() => void confirmCall(api, row.id).then(said)}>
            Confirm
          </button>
        </p>
      )}
    </>
  );
}

/** The goals folder: the one in use, the default beside it, Save and Use the default. A refusal shows under the box and saves nothing. */
export function GoalsDirField({ dir, defaultDir }: { dir: string; defaultDir: string }) {
  const api = useApi();
  const [text, setText] = useState(dir);
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  // A save (or a hand edit of settings.json) redraws the box from the folder in force.
  useEffect(() => setText(dir), [dir]);

  const save = async (value: string): Promise<void> => {
    const why = await setDirCall(api, value);
    setSaid(why === null ? { ok: true, text: value.trim() === '' ? 'Saved: using the default folder.' : 'Saved.' } : { ok: false, text: why });
  };

  return (
    <section className="goals-dir">
      <h2>Goals folder</h2>
      <div className="actions">
        <input
          type="text"
          className="goals-dir-input"
          aria-label="Goals folder"
          value={text}
          onChange={(e) => {
            setSaid(null);
            setText(e.target.value);
          }}
        />
        <button type="button" className="primary" onClick={() => void save(text)}>
          Save
        </button>
        <button
          type="button"
          onClick={() => {
            setText(defaultDir);
            void save('');
          }}
        >
          Use the default
        </button>
      </div>
      <p className="muted">
        Default: <code>{defaultDir}</code>
      </p>
      {said && <p className={said.ok ? 'muted' : 'error'}>{said.text}</p>}
    </section>
  );
}
