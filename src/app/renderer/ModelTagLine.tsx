// The model and effort a job runs on, as a card and a project's job row show it.

import type { CardView, ModelTag } from '../board.js';

/** The risk tier ARIADNE decided from the changed files, as a small badge; the tooltip says why. Nothing before one is decided. */
export function RiskBadge({ risk }: { risk: CardView['risk'] }) {
  if (!risk) return null;
  return (
    <span className={`badge risk risk-${risk.tier}`} title={risk.title}>
      {risk.text}
    </span>
  );
}

/**
 * A job's model tag (`modelTagOf`): "build · Sonnet, high" in normal text while a step runs, muted otherwise
 * ("next · understand · Sonnet, medium" before any run), and a small Hard badge for a Hard job. Its tooltip says so when
 * claude ran another model than ARIADNE asked for. `className` is the line's own (a card's, or a project row's); the
 * text is cut with … when long, the badge kept. Exported for other hosts as well as the board.
 */
export function ModelTagLine({ tag, className = 'card-line card-model', risk = null }: { tag: ModelTag; className?: string; risk?: CardView['risk'] }) {
  return (
    <span className={`${className} ${tag.tone}`} {...(tag.title !== null ? { title: tag.title } : {})}>
      <span className="model-text">{tag.text}</span>
      <RiskBadge risk={risk} />
      {tag.lean === true && (
        <span className="badge lean" title="Lean: no understand, plan or recheck; one review on its own row">
          Lean
        </span>
      )}
      {tag.hard && (
        <span className="badge hard" title="Hard: build and fix run on Opus, high">
          Hard
        </span>
      )}
    </span>
  );
}
