// The banner under the header, on every screen: one chip per live job, with its place in the pipeline drawn as dots.
// Pure, so the window's React code only draws it. Its colour is the card's own (`cardState`), so what waits on Nick
// still comes only from waitsOnYou.

import type { Job, Stage } from '../core/job.js';
import { displayTitle } from '../core/title.js';
import { COLUMNS, type CardState, cardState, formatDuration, nowLine } from './board.js';

/** The pipeline a chip draws: the board's columns without Done. */
export const BANNER_STAGES: { stage: Stage; label: string }[] = COLUMNS.filter((c) => c.stage !== 'done');

export const BANNER_EMPTY = 'Nothing is running.';

export interface BannerChip {
  id: string;
  /** The short title (`displayTitle`). */
  title: string;
  state: CardState;
  stage: Stage;
  /** Where the job is in `BANNER_STAGES`: 0 is Queued. */
  stageIndex: number;
  stageCount: number;
  /** The stage's name, e.g. "Building". */
  stageLabel: string;
  /** The card's "now" line, e.g. "Build: running"; may be empty. */
  now: string;
  inStageMs: number;
  /** The hover text: title, then stage, now line and time in the stage, then the job id. */
  tooltip: string;
  /** The same in one line, for a screen reader. */
  label: string;
}

export interface BannerView {
  chips: BannerChip[];
  /** Shown when there are no chips; null otherwise. */
  note: string | null;
}

/** The banner: every job neither in Done nor cleared, oldest first. */
export function bannerOf(jobs: Job[], now: number): BannerView {
  const chips = jobs
    .filter((j) => j.cleared === null && j.stage !== 'done')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((j) => chipOf(j, now));
  return { chips, note: chips.length === 0 ? BANNER_EMPTY : null };
}

function chipOf(job: Job, now: number): BannerChip {
  const stageIndex = Math.max(0, BANNER_STAGES.findIndex((s) => s.stage === job.stage));
  const stageLabel = BANNER_STAGES[stageIndex]?.label ?? job.stage;
  const title = displayTitle(job);
  const line = nowLine(job);
  const inStageMs = Math.max(0, now - Date.parse(job.stageSince));
  const where = [stageLabel, line, formatDuration(inStageMs)].filter((s) => s !== '').join(' · ');
  return {
    id: job.id,
    title,
    state: cardState(job),
    stage: job.stage,
    stageIndex,
    stageCount: BANNER_STAGES.length,
    stageLabel,
    now: line,
    inStageMs,
    tooltip: `${title}\n${where}\n${job.id}`,
    label: `${title}: ${where}`,
  };
}
