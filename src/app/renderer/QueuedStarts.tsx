// Queued starts: what Nick pressed Start on while its repo was busy, in the order they will run. Shown at the top of the
// board's first column (the To do) and under Up next. It is a list, not a card: a queued start is a stored request, no
// job, so it has no edge colour, is never counted in Waiting on you and raises no notification. Take it off the queue
// works at any time; ▲ / ▼ (past the nearest queued start on the same repo) and dragging one onto another reorder it.

import { type DragEvent, useState } from 'react';
import type { QueueEntryView } from '../../core/project.js';
import { useApi } from './apiContext.js';

/** The key a queued start is dragged and dropped by. */
const keyOf = (q: Pick<QueueEntryView, 'project' | 'plannedId'>): string => `${q.project}\n${q.plannedId}`;

export function QueuedStarts({ queue }: { queue: QueueEntryView[] | undefined }) {
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  if (!queue || queue.length === 0) return null;

  const act = async (run: (() => Promise<string | null>) | undefined): Promise<void> => {
    if (!run) return;
    setBusy(true);
    setWhy(null);
    const said = await run();
    setBusy(false);
    if (said) setWhy(said);
  };

  return (
    <section className="queued-starts" aria-label="Queued starts">
      <h3>
        Queued starts <span className="count">{queue.length}</span>
      </h3>
      <ol>
        {queue.map((q, i) => {
          const key = keyOf(q);
          return (
            <li
              key={key}
              className={`queued-start${over === key ? ' drop-over' : ''}`}
              draggable={!busy}
              onDragStart={(e: DragEvent) => {
                e.dataTransfer.setData('text/plain', key);
                e.dataTransfer.effectAllowed = 'move';
                setDragging(key);
              }}
              onDragEnd={() => {
                setDragging(null);
                setOver(null);
              }}
              onDragOver={(e: DragEvent) => {
                if (dragging === null || dragging === key) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (over !== key) setOver(key);
              }}
              onDrop={(e: DragEvent) => {
                e.preventDefault();
                const from = queue.find((x) => keyOf(x) === dragging);
                setDragging(null);
                setOver(null);
                if (from && keyOf(from) !== key) {
                  void act(api.projectQueueMove?.bind(api, from.project, from.plannedId, { before: { project: q.project, plannedId: q.plannedId } }));
                }
              }}
            >
              <span className="queued-move">
                <button
                  type="button"
                  className="step-button"
                  aria-label={`Move ${q.plannedId} up the queue`}
                  title="Run earlier"
                  disabled={busy || i === 0}
                  onClick={() => void act(api.projectQueueMove?.bind(api, q.project, q.plannedId, 'up'))}
                >
                  ▲
                </button>
                <button
                  type="button"
                  className="step-button"
                  aria-label={`Move ${q.plannedId} down the queue`}
                  title="Run later"
                  disabled={busy || i === queue.length - 1}
                  onClick={() => void act(api.projectQueueMove?.bind(api, q.project, q.plannedId, 'down'))}
                >
                  ▼
                </button>
              </span>
              <span className="grow queued-text">
                <span className="queued-title">
                  <strong>
                    {q.project} · {q.plannedId}
                  </strong>{' '}
                  {q.title}
                </span>
                <span className="muted small queued-line">{q.line}</span>
              </span>
              <button type="button" disabled={busy} onClick={() => void act(api.projectUnqueue?.bind(api, q.project, q.plannedId))}>
                Take it off the queue
              </button>
            </li>
          );
        })}
      </ol>
      {why && <p className="error small">{why}</p>}
    </section>
  );
}
