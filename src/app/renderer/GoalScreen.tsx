// One goal: its route drawn as columns by dependency depth, so what a job needs is always to its left. Merged jobs are
// ticked, the longest unmerged chain is marked, blockers carry a badge, and a job that doesn't exist is drawn as
// missing, never dropped. A box whose planned job has a job opens it, as a card does; the others aren't clickable. The
// dependencies are the "needs" text in each box and the column order (no drawn lines).

import { type GoalDetail, type RouteBox, boxAction, chainLine, mergedLine, nextLine, waitingLine } from '../goals.js';

export function GoalScreen({ goal, back, open }: { goal: GoalDetail; back: () => void; open: (jobId: string) => void }) {
  const { row, layout } = goal;
  const next = nextLine(row);
  return (
    <main className="page goal-screen">
      <p>
        <button type="button" className="link" onClick={back}>
          ← Goals
        </button>
      </p>
      <h1>{row.name}</h1>
      {goal.doneWhen && <p className="muted">Done when: {goal.doneWhen}</p>}
      <p className="muted">{[mergedLine(row), ...(next ? [next] : []), waitingLine(row), chainLine(row)].join(' · ')}</p>
      {row.confirmed && <p className="muted">Confirmed.</p>}
      {row.confirmable && <p className="hot">All merged: confirm on the Goals screen.</p>}
      <h2>Route</h2>
      {layout.columns.length === 0 ? (
        <p className="muted">Nothing on the route.</p>
      ) : (
        <div className="route">
          {layout.columns.map((col, i) => (
            <ol key={i} className="route-col">
              {col.map((box) => (
                <RouteBoxView key={box.key} box={box} open={open} />
              ))}
            </ol>
          ))}
        </div>
      )}
    </main>
  );
}

function RouteBoxView({ box, open }: { box: RouteBox; open: (jobId: string) => void }) {
  const action = boxAction(box, open);
  const classes = ['route-box', box.state, box.merged ? 'merged' : '', box.onChain ? 'chain' : '', box.missing ? 'missing' : '', box.blocker ? 'blocked' : '']
    .filter(Boolean)
    .join(' ');
  const body = (
    <>
      <span className="route-id">
        {box.merged ? '✓ ' : ''}
        {box.id}
        <span className="muted"> · {box.project}</span>
      </span>
      {box.missing ? (
        <span className="route-line">missing: not in any project file</span>
      ) : (
        <>
          <span className="route-line">{box.title}</span>
          <span className="route-line muted">{box.state}</span>
        </>
      )}
      {box.needs.length > 0 && <span className="route-line muted">needs {box.needs.join(', ')}</span>}
      {box.onChain && <span className="badge chain-badge">chain</span>}
      {box.blocker && <span className="badge blocker-badge">{box.blocker}</span>}
    </>
  );
  return (
    <li className={classes}>
      {action ? (
        <button type="button" className="route-open" title={`Open job ${box.jobId}`} onClick={action}>
          {body}
        </button>
      ) : (
        <div className="route-static">{body}</div>
      )}
    </li>
  );
}
