// The banner under the header, on every screen: is everything running? One thin strip, left to right: a health light
// for the whole app, one chip per live job (its step and how long, with a live dot), and the usage limits. Pure, so
// the window's React code only draws it: the caller passes the clock (`now`). What waits on Nick comes only from
// waitsOnYou, and "quiet" only from What's happening's own rule (`quietMsOf`), so the light and that screen agree.

import { type Job, waitsOnYou } from '../core/job.js';
import { type NovaNote, type NovaState, novaBannerOf } from '../core/novasync.js';
import { itemTitle } from '../core/title.js';
import type { DestinationStatus } from '../runner/destinations.js';
import type { StepActivity, UsageReading } from '../runner/runner.js';
import type { StepRun } from '../store/store.js';
import { COLUMNS, type CardState, type StepState, STEP_NAMES, cardState, formatDuration, heldLine, heldRestartOf, stepsOf } from './board.js';
import { quietMsOf } from './dashboard.js';

export const NOTHING_RUNNING = 'Nothing running';
export const USAGE_NOT_READ = 'usage: not read yet';
export const NO_ACTIVITY_SEEN = 'no activity seen since the app started';

/** A light's colour: the health light's, a usage bar's. */
export type Light = 'green' | 'amber' | 'red' | 'grey';

/** The health light: the worst there is, in a few words. */
export interface Health {
  light: Light;
  text: string;
}

/**
 * A chip's live dot: a sign of life seen lately (pulses), running with none seen since the app started (steady),
 * quiet past the limit, stopped, waiting on Nick (outlined), or not running (idle).
 */
export type Life = 'live' | 'steady' | 'quiet' | 'stopped' | 'waiting' | 'idle';

export interface BannerChip {
  id: string;
  /** The short title (`itemTitle`: a project job has its item id first). */
  title: string;
  /** The card's state, for the chip's coloured edge. */
  state: CardState;
  life: Life;
  /** The current step's name, or the stage's ("Queued", "PR") when no step is on the job. */
  step: string;
  /** How long: the step's unfinished run while it runs, otherwise the time in the stage. */
  timeMs: number;
  /** `step` and the time, as the chip shows them: "Build · 12 min". */
  text: string;
  /** The hover text: the title, every step marked done, now or to come, the last sign of life, then the job id. */
  tooltip: string;
  /** The chip in one line, for a screen reader. */
  label: string;
}

export interface UsageBar {
  key: string;
  /** "Session", "Week", or from the key: "Week (opus)". */
  label: string;
  /** Rounded; the colour is judged on this number. */
  percent: number;
  light: Light;
  /** Local 24-hour: "17:20" when today, "Wed 21:00" otherwise. */
  resets: string;
  /** "Session 89% · resets 17:20". */
  text: string;
}

export interface UsageView {
  /** When the reading came in, "14:52". */
  asOf: string;
  bars: UsageBar[];
}

export interface BannerView {
  health: Health;
  /** Every job neither in Done nor cleared, oldest first. */
  chips: BannerChip[];
  /** Null when no step has given a reading since the app started: show USAGE_NOT_READ. */
  usage: UsageView | null;
  /** A destination ARIADNE reports to that the last try didn't reach ("NEURO: not reached"); none while all are reached. */
  links: LinkNote[];
  /** A held restart: "Restart held · 2 steps · 12 min", opening the deploy's job; null while none is held. */
  restart: RestartNote | null;
  /** "Sign in to NOVA", once, when NOVA refused the token or none is held and an address is set; null otherwise. */
  nova: NovaNote | null;
}

/** The banner's note for a held restart. */
export interface RestartNote {
  /** The job whose deploy holds it: a click opens it. */
  jobId: string;
  text: string;
  /** Each step it waits on, with its job and time. */
  tooltip: string;
}

/** The held restart's note, from the first job whose deploy holds one (there is only ever one hold). */
export function restartNoteOf(jobs: Job[], runs: StepRun[], now: number): RestartNote | null {
  for (const job of jobs) {
    const held = heldRestartOf(job, jobs, runs, now);
    if (held === null) continue;
    const n = held.steps.length;
    return {
      jobId: job.id,
      text: `Restart held · ${n} step${n === 1 ? '' : 's'} · ${formatDuration(held.waitedMs)}`,
      tooltip: [heldLine(held), ...held.steps.map((s) => `${s.title}: ${s.step}, ${formatDuration(s.runMs)}`), 'No queued job starts until it restarts. Open the job for Restart now or Not now.'].join('\n'),
    };
  }
  return null;
}

/** "NEURO: not reached", with why and when it last got through in the tooltip. */
export interface LinkNote {
  name: string;
  text: string;
  tooltip: string;
}

/** The banner's note for each destination the last try didn't reach, and for a destinations.json that is refused. */
export function linksOf(destinations: DestinationStatus[], now: number): LinkNote[] {
  return destinations
    .filter((d) => d.reached === false)
    .map((d) => {
      if (d.kind === 'settings') return { name: d.name, text: `${d.name}: not read`, tooltip: `${d.why ?? 'refused'}\nNothing is reported until it is fixed.` };
      const last = d.lastOkAt === null ? 'not reached since the app started' : `last got through ${clockOf(Date.parse(d.lastOkAt), now)}`;
      return { name: d.name, text: `${d.name}: not reached`, tooltip: `${d.why ?? 'not reached'}\n${last}\nARIADNE carries on, and tries again.` };
    });
}

export interface BannerInput {
  jobs: Job[];
  /** The live jobs' step runs: a running chip's time and every chip's step list come from them. */
  runs: StepRun[];
  /** The runner's activity, by job (`runner.activity()`). */
  activity: Record<string, StepActivity>;
  /** The latest usage reading (`runner.usage()`). */
  usage: UsageReading | null;
  /** Each destination's status (`reporter.status()`); none with no destinations.json. */
  destinations?: DestinationStatus[];
  /** Where reporting to NOVA stands (`NovaSync.state()`); none in a host without it. */
  nova?: NovaState;
  now: number;
}

export function bannerOf({ jobs, runs, activity, usage, destinations = [], nova, now }: BannerInput): BannerView {
  const chips = jobs
    .filter((j) => j.cleared === null && j.stage !== 'done')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((j) =>
      chipOf(
        j,
        runs.filter((r) => r.jobId === j.id),
        activity[j.id],
        now,
      ),
    );
  return {
    health: healthOf(jobs, activity, now),
    chips,
    usage: usageOf(usage, now),
    links: linksOf(destinations, now),
    restart: restartNoteOf(jobs, runs, now),
    nova: novaBannerOf(nova),
  };
}

/**
 * The health light, worst first: red for any stopped job or failed deploy (a merged commit not live); amber for any
 * waiting on Nick (every uncleared job, as the header counts them, so a done job's Jira write counts) or any step
 * quiet past the limit; green when something runs and nothing is wrong; grey when nothing runs. Each job counts once,
 * in its worst kind. Queued jobs and jobs sitting at an open PR count as nothing.
 */
export function healthOf(jobs: Job[], activity: Record<string, StepActivity>, now: number): Health {
  const live = jobs.filter((j) => j.cleared === null);
  const stopped = live.filter((j) => j.stopped !== null);
  const deployFailed = live.filter((j) => j.stopped === null && j.deploy?.state === 'failed');
  const waiting = live.filter((j) => j.stopped === null && j.deploy?.state !== 'failed' && waitsOnYou(j));
  const quiet = live
    .filter((j) => !waitsOnYou(j))
    .map((j) => quietMsOf(j, activity[j.id], now))
    .filter((ms): ms is number => ms !== null);
  const running = live.filter((j) => j.running);

  const parts: string[] = [];
  if (stopped.length > 0) parts.push(`${stopped.length} stopped`);
  if (deployFailed.length > 0) parts.push(`${deployFailed.length} deploy${deployFailed.length === 1 ? '' : 's'} failed`);
  if (waiting.length > 0) parts.push(`${waiting.length} waiting on you`);
  if (quiet.length === 1) parts.push(`1 quiet for ${formatDuration(quiet[0] ?? 0)}`);
  if (quiet.length > 1) parts.push(`${quiet.length} quiet, longest ${formatDuration(Math.max(...quiet))}`);
  if (parts.length > 0) return { light: stopped.length > 0 || deployFailed.length > 0 ? 'red' : 'amber', text: parts.join(' · ') };
  if (running.length === 1) return { light: 'green', text: '1 running' };
  if (running.length > 1) return { light: 'green', text: `All ${running.length} running` };
  return { light: 'grey', text: NOTHING_RUNNING };
}

const MARKS: Record<StepState, string> = { done: '✓', running: '▶', waiting: '⏸', stopped: '✕', later: '○' };

function chipOf(job: Job, runs: StepRun[], activity: StepActivity | undefined, now: number): BannerChip {
  const title = itemTitle(job);
  const ago = (at: string): number => Math.max(0, now - Date.parse(at));
  const current = runs.filter((r) => r.endedAt === null).sort((a, b) => b.id - a.id)[0];
  const step = job.step ? STEP_NAMES[job.step] : (COLUMNS.find((c) => c.stage === job.stage)?.label ?? job.stage);
  const timeMs = job.running && current ? ago(current.startedAt) : ago(job.stageSince);
  const text = `${step} · ${formatDuration(timeMs)}`;
  const life = lifeOf(job, activity, now);

  const steps = stepsOf(job, runs).map((s) => {
    const mark = MARKS[s.state];
    return s.state === 'done' || s.state === 'later' ? `${mark} ${s.name}` : `${mark} ${s.name} (${formatDuration(timeMs)})`;
  });
  const last = activity?.lastEventAt ? `last activity ${formatDuration(ago(activity.lastEventAt))} ago` : job.running ? NO_ACTIVITY_SEEN : 'not running now';
  return {
    id: job.id,
    title,
    state: cardState(job),
    life,
    step,
    timeMs,
    text,
    tooltip: [title, ...steps, last, job.id].join('\n'),
    label: `${title}: ${text}, ${LIFE_WORDS[life]}`,
  };
}

const LIFE_WORDS: Record<Life, string> = {
  live: 'running',
  steady: 'running, no activity seen yet',
  quiet: 'quiet',
  stopped: 'stopped',
  waiting: 'waiting on you',
  idle: 'not running',
};

/** The live dot. Stopped and waiting come first, as on the card; then a running step's signs of life. */
export function lifeOf(job: Job, activity: StepActivity | undefined, now: number): Life {
  if (job.stopped !== null) return 'stopped';
  if (waitsOnYou(job)) return 'waiting';
  if (!job.running) return 'idle';
  if (quietMsOf(job, activity, now) !== null) return 'quiet';
  return activity?.lastEventAt ? 'live' : 'steady';
}

/** Amber from 80%, red from 95%, on the shown (rounded) percentage. */
export function usageLight(percent: number): Light {
  if (percent >= 95) return 'red';
  if (percent >= 80) return 'amber';
  return 'green';
}

/**
 * A window's name from its key: `five_hour` Session, `seven_day` Week, `<one of those>_<x>` "Session (x)" or
 * "Week (x)", anything else its key with spaces.
 */
export function usageLabel(key: string): string {
  const named: [string, string][] = [
    ['five_hour', 'Session'],
    ['seven_day', 'Week'],
  ];
  for (const [prefix, name] of named) {
    if (key === prefix) return name;
    if (key.startsWith(`${prefix}_`)) return `${name} (${key.slice(prefix.length + 1).replace(/_/g, ' ')})`;
  }
  return key.replace(/_/g, ' ');
}

const ORDER = ['five_hour', 'seven_day'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The usage view, or null with no reading: Session, Week, then any other window by key. */
export function usageOf(reading: UsageReading | null, now: number): UsageView | null {
  if (reading === null) return null;
  const rank = (key: string): number => {
    const i = ORDER.indexOf(key);
    return i === -1 ? ORDER.length : i;
  };
  const bars = [...reading.windows]
    .sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key))
    .map((w) => {
      const label = usageLabel(w.key);
      const percent = Math.round(w.utilization * 100);
      const resets = clockOf(w.resetsAt * 1000, now);
      return { key: w.key, label, percent, light: usageLight(percent), resets, text: `${label} ${percent}% · resets ${resets}` };
    });
  return { asOf: hhmm(new Date(Date.parse(reading.at))), bars };
}

/** Local 24-hour time, with the weekday in front unless it falls on `now`'s day. */
export function clockOf(at: number, now: number): string {
  const d = new Date(at);
  const today = new Date(now);
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return sameDay ? hhmm(d) : `${DAYS[d.getDay()]} ${hhmm(d)}`;
}

function hhmm(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
