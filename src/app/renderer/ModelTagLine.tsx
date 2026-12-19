// The model and effort a job runs on, as a card and a project's job row show it.

import type { ModelTag } from '../board.js';

/**
 * A job's model tag (`modelTagOf`): "build · Sonnet, high" in normal text while a step runs, muted otherwise
 * ("next · understand · Sonnet, medium" before any run), and a small Hard badge for a Hard job. Its tooltip says so when
 * claude ran another model than ARIADNE asked for. `className` is the line's own (a card's, or a project row's); the
 * text is cut with … when long, the badge kept. Exported for other hosts as well as the board.
 */
export function ModelTagLine({ tag, className = 'card-line card-model' }: { tag: ModelTag; className?: string }) {
  return (
    <span className={`${className} ${tag.tone}`} {...(tag.title !== null ? { title: tag.title } : {})}>
      <span className="model-text">{tag.text}</span>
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
