import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { NOTHING_RUNNING, NO_ACTIVITY_SEEN, USAGE_NOT_READ, bannerOf, healthOf, usageLabel, usageOf } from '../../src/app/banner.js';
import { type Job, type JiraWrite, createJob } from '../../src/core/job.js';
import { displayTitle } from '../../src/core/title.js';
import { parseEvent } from '../../src/runner/claude.js';
import type { DestinationStatus } from '../../src/runner/destinations.js';
import type { StepActivity, UsageReading } from '../../src/runner/runner.js';
import type { StepRun } from '../../src/store/store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// Local times, so a reset "today" or on "Wed" means the day on this machine's clock, as in the window. Sat 12 Dec 2026.
const NOW = new Date(2026, 11, 12, 14, 0, 0).getTime();
const MIN = 60_000;
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * MIN).toISOString();
const unix = (d: Date): number => d.getTime() / 1000;

const job = (id: string, over: Partial<Job> = {}, createdMinutesAgo = 60): Job => ({
  ...createJob({ id, request: `Request of ${id}`, kind: 'build', repoPath: 'C:/r/x', baseBranch: 'main' }, at(createdMinutesAgo)),
  ...over,
});
const building = (id: string, over: Partial<Job> = {}, createdMinutesAgo = 60): Job =>
  job(id, { stage: 'building', step: 'build', running: true, ...over }, createdMinutesAgo);
const approval = { id: 'a1', tool: 'Bash', summary: 'npm install' };
const seen = (minutesAgo: number): StepActivity => ({ lastEventAt: at(minutesAgo), calls: [] });

let nextRun = 1;
const run = (jobId: string, step: StepRun['step'], over: Partial<StepRun> = {}): StepRun => ({
  id: nextRun++,
  jobId,
  step,
  sessionId: 's',
  pid: null,
  startedAt: at(60),
  endedAt: null,
  apiKeySource: 'none',
  outcome: null,
  durationMs: null,
  numTurns: null,
  costUsd: null,
  claudePath: null,
  claudeVersion: null,
  model: null,
  effort: null,
  modelUsed: null,
  ...over,
});

const view = (jobs: Job[], activity: Record<string, StepActivity> = {}, runs: StepRun[] = [], usage: UsageReading | null = null) =>
  bannerOf({ jobs, runs, activity, usage, now: NOW });
const health = (jobs: Job[], activity: Record<string, StepActivity> = {}) => healthOf(jobs, activity, NOW);

describe('the health light', () => {
  it('is green with how many run when each running step shows signs of life', () => {
    const two = [building('a'), building('b')];
    expect(health(two, { a: seen(1 / 3), b: seen(1 / 3) })).toEqual({ light: 'green', text: 'All 2 running' });
    expect(health([building('a')], { a: seen(1 / 3) })).toEqual({ light: 'green', text: '1 running' });
  });

  it('is amber when a job waits on Nick: a question, or an approval card on a running step', () => {
    const question = job('q', { stage: 'building', step: 'build', waiting: { kind: 'question', text: 'Which one?' } });
    expect(health([building('a'), question], { a: seen(0.5) })).toEqual({ light: 'amber', text: '1 waiting on you' });
    const asking = building('p', { approvals: [approval] });
    expect(health([building('a'), asking], { a: seen(0.5), p: seen(0.5) })).toEqual({ light: 'amber', text: '1 waiting on you' });
  });

  it('is amber when a running step has been quiet for more than 5 minutes, and says how long', () => {
    expect(health([building('a')], { a: seen(6) })).toEqual({ light: 'amber', text: '1 quiet for 6 min' });
    expect(health([building('a'), building('b')], { a: seen(7), b: seen(12) })).toEqual({ light: 'amber', text: '2 quiet, longest 12 min' });
    expect(health([building('a')], { a: seen(4) })).toEqual({ light: 'green', text: '1 running' });
  });

  it('never calls a step quiet with no sign of life seen since the app started', () => {
    // No activity entry, 20 minutes into its run.
    const v = view([building('a')], {}, [run('a', 'build', { startedAt: at(20) })]);
    expect(v.health).toEqual({ light: 'green', text: '1 running' });
  });

  it('counts a step paused on an approval as waiting, not quiet, however long since its last event', () => {
    const paused = building('p', { approvals: [approval] });
    expect(health([paused], { p: seen(20) })).toEqual({ light: 'amber', text: '1 waiting on you' });
  });

  it('is red when a job has stopped, with the stopped count first', () => {
    const jobs = [
      job('s', { stage: 'building', step: 'build', stopped: { reason: 'crashed' } }),
      job('w', { stage: 'plan', step: 'plan', waiting: { kind: 'approve-plan' } }),
      building('r'),
    ];
    expect(health(jobs, { r: seen(0.5) })).toEqual({ light: 'red', text: '1 stopped · 1 waiting on you' });
  });

  it('is grey "Nothing running" with no jobs, or only a queued job and one at an open PR', () => {
    expect(health([])).toEqual({ light: 'grey', text: NOTHING_RUNNING });
    expect(NOTHING_RUNNING).toBe('Nothing running');
    const idle = [job('q'), job('p', { stage: 'pr', prUrl: 'https://github.com/o/r/pull/1' })];
    expect(health(idle)).toEqual({ light: 'grey', text: 'Nothing running' });
  });

  it("counts a done job's Jira write waiting for approval, as the header does", () => {
    const write: JiraWrite = { id: 'w1', ticket: 'ND-1', kind: 'transition', value: 'Done', comment: null, title: 'Move ND-1 to Done', state: 'proposed', result: null };
    expect(health([job('d', { stage: 'done', jiraWrites: [write] })])).toEqual({ light: 'amber', text: '1 waiting on you' });
  });

  it('opens What\'s happening when clicked, and a chip still opens its job', () => {
    // No renderer harness here: read the window's source, as userdata.test.ts does for main.ts.
    const main = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'main.tsx'), 'utf8');
    const mount = main.indexOf("<Banner jobs={state.jobs} data={state.banner} now={now} open={setJobId} openHappening={() => show('happening')} update={state.update} />");
    expect(mount, 'main.tsx mounts the banner under the header, outside the view switch').toBeGreaterThan(main.indexOf('</header>'));
    expect(mount).toBeLessThan(main.indexOf('{job ? ('));
    expect(main.match(/<Banner /g)).toHaveLength(1);
    const component = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'Banner.tsx'), 'utf8');
    expect(component).toContain('onClick={openHappening}');
    expect(component).toContain('onClick={() => open(chip.id)}');
  });
});

describe('the chips', () => {
  it('gives one chip per job neither in Done nor cleared, oldest first, titled with its short title', () => {
    const ticket = job('t', { ticketKey: 'ND-615', title: 'ND-615 · Short titles on cards' }, 40);
    const jobs = [
      job('cleared', { stage: 'building', step: 'build', cleared: { at: at(1), auto: false } }, 5),
      job('done', { stage: 'done' }, 10),
      building('b', {}, 20),
      ticket,
    ];
    const chips = view(jobs).chips;
    expect(chips.map((c) => [c.id, c.title])).toEqual([
      ['t', displayTitle(ticket)],
      ['b', 'Request of b'],
    ]);
    expect(chips[0]?.title).toBe('ND-615 · Short titles on cards');
  });

  it("shows the running step's name and how long its unfinished run has gone, with no stage dots", () => {
    const runs = [run('b', 'understand', { startedAt: at(40), endedAt: at(30), outcome: 'finished' }), run('b', 'build', { startedAt: at(12) })];
    const chip = view([building('b', { stageSince: at(30) })], { b: seen(0.5) }, runs).chips[0];
    expect(chip?.step).toBe('Build');
    expect(chip?.timeMs).toBe(12 * MIN);
    expect(chip?.text).toBe('Build · 12 min');
    expect(Object.keys(chip ?? {}).filter((k) => /stage|dot/i.test(k))).toEqual([]);
    const component = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'Banner.tsx'), 'utf8');
    expect(component).not.toMatch(/className=\{?[`'"]dots?\b/);
  });

  it("shows the stage's label and time in it when no step is on the job", () => {
    const chips = view([job('q', { stageSince: at(3) }, 30), job('p', { stage: 'pr', prUrl: 'https://x/pull/1', stageSince: at(65) }, 20)]).chips;
    expect(chips.map((c) => c.text)).toEqual(['Queued · 3 min', 'PR · 1 h 05']);
  });

  it('gives each chip its live dot: live, quiet, stopped, waiting, steady or idle', () => {
    const jobs = [
      building('live', {}, 60),
      building('quiet', {}, 50),
      job('stopped', { stage: 'building', step: 'build', stopped: { reason: 'crashed' } }, 40),
      building('waiting', { approvals: [approval] }, 30),
      building('steady', {}, 20),
      job('idle', {}, 10),
    ];
    const chips = view(jobs, { live: seen(0.3), quiet: seen(6), waiting: seen(0.3) }).chips;
    expect(chips.map((c) => [c.id, c.life])).toEqual([
      ['live', 'live'],
      ['quiet', 'quiet'],
      ['stopped', 'stopped'],
      ['waiting', 'waiting'],
      ['steady', 'steady'],
      ['idle', 'idle'],
    ]);
    // The chip keeps its card colour.
    expect(chips.map((c) => c.state)).toEqual(['running', 'running', 'failed', 'waiting', 'running', 'idle']);
  });

  it('pulses only a live dot, and nothing under prefers-reduced-motion', () => {
    const css = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'styles.css'), 'utf8');
    const animated = [...css.matchAll(/([^{}]+)\{[^{}]*animation:([^;]+);/g)].filter((m) => m[2]?.trim() !== 'none').map((m) => m[1]?.trim());
    expect(animated).toEqual(['.live-dot.live']);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{ \.live-dot\.live \{ animation: none; \} \}/);
    expect(css).toMatch(/\.live-dot\.waiting \{[^}]*background: transparent;[^}]*border: 2px solid/);
  });

  it('lists every step as done, now or to come on hover, then the last sign of life, then the job id', () => {
    const runs = [
      run('b', 'understand', { startedAt: at(50), endedAt: at(40), outcome: 'finished' }),
      run('b', 'plan', { startedAt: at(40), endedAt: at(30), outcome: 'finished' }),
      run('b', 'build', { startedAt: at(12) }),
    ];
    const b = building('b', { title: 'ND-905 · Fix the export', visibleChange: true });
    const chip = view([b], { b: { lastEventAt: new Date(NOW - 20_000).toISOString(), calls: [] } }, runs).chips[0];
    expect(chip?.tooltip.split('\n')).toEqual([
      'ND-905 · Fix the export',
      '✓ Understand',
      '✓ Plan',
      '▶ Build (12 min)',
      '○ Independent review',
      '○ Open the PR',
      'last activity 20 s ago',
      'b',
    ]);
    const unseen = view([b], {}, runs).chips[0];
    expect(unseen?.tooltip.split('\n').at(-2)).toBe(NO_ACTIVITY_SEEN);
    expect(NO_ACTIVITY_SEEN).toBe('no activity seen since the app started');
  });
});

describe('usage', () => {
  const fixture = readFileSync(join(ROOT, 'test', 'runner', 'fixtures', 'rate-limit-event.jsonl'), 'utf8').trim();
  /** The recorded line with its numbers set: utilization, and resetsAt from local dates. */
  const recorded = (fiveHour: number, sevenDay: number, extra: Record<string, unknown> = {}): string => {
    const e = JSON.parse(fixture) as { rate_limit_info: { unifiedWindows: Record<string, Record<string, unknown>> } };
    const w = e.rate_limit_info.unifiedWindows;
    w.five_hour = { ...w.five_hour, utilization: fiveHour, resetsAt: unix(new Date(2026, 11, 12, 17, 20)) };
    w.seven_day = { ...w.seven_day, utilization: sevenDay, resetsAt: unix(new Date(2026, 11, 16, 21, 0)) };
    Object.assign(w, extra);
    return JSON.stringify(e);
  };
  const readingOf = (line: string, atTime = new Date(2026, 11, 12, 13, 52)): UsageReading => {
    const event = parseEvent(line);
    if (event?.type !== 'rate-limit') throw new Error(`not a reading: ${line}`);
    return { at: atTime.toISOString(), windows: event.windows };
  };

  it('shows the Session and Week windows of a recorded rate_limit_event, with local reset times and its age', () => {
    const usage = usageOf(readingOf(recorded(0.89, 0.48)), NOW);
    expect(usage?.bars.map((b) => b.text)).toEqual(['Session 89% · resets 17:20', 'Week 48% · resets Wed 21:00']);
    expect(usage?.bars.map((b) => [b.label, b.percent, b.light, b.resets])).toEqual([
      ['Session', 89, 'amber', '17:20'],
      ['Week', 48, 'green', 'Wed 21:00'],
    ]);
    expect(usage?.asOf).toBe('13:52');
  });

  it('colours a bar amber from 80% and red from 95%, on the shown percentage', () => {
    const lights = (u: number) => usageOf(readingOf(recorded(u, 0.1)), NOW)?.bars[0];
    expect([0.79, 0.8, 0.94, 0.95].map((u) => lights(u)?.light)).toEqual(['green', 'amber', 'amber', 'red']);
    expect([lights(0.795)?.percent, lights(0.795)?.light]).toEqual([80, 'amber']);
  });

  it('shows any other window as its own bar, labelled from its key, after Session and Week', () => {
    const extra = { seven_day_opus: { utilization: 0.31, resetsAt: unix(new Date(2026, 11, 13, 9, 5)), status: 'allowed' } };
    const usage = usageOf(readingOf(recorded(0.5, 0.6, extra)), NOW);
    expect(usage?.bars.map((b) => b.text)).toEqual(['Session 50% · resets 17:20', 'Week 60% · resets Wed 21:00', 'Week (opus) 31% · resets Sun 09:05']);
    expect(['five_hour_sonnet', 'seven_day_oauth_apps', 'other_window'].map(usageLabel)).toEqual(['Session (sonnet)', 'Week (oauth apps)', 'other window']);
  });

  it('says "usage: not read yet", with no bars, when no step has given a reading', () => {
    expect(usageOf(null, NOW)).toBeNull();
    expect(view([]).usage).toBeNull();
    expect(USAGE_NOT_READ).toBe('usage: not read yet');
    const component = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'Banner.tsx'), 'utf8');
    expect(component).toContain('{view.usage === null ? (');
    expect(component).toContain('{USAGE_NOT_READ}');
  });

  it('carries the reading through bannerOf', () => {
    const v = view([], {}, [], readingOf(recorded(0.89, 0.48)));
    expect(v.usage?.bars.map((b) => b.percent)).toEqual([89, 48]);
  });
});

describe('where ARIADNE reports', () => {
  const status = (over: Partial<DestinationStatus> = {}): DestinationStatus => ({ name: 'NEURO', kind: 'neuro', reached: true, why: null, lastOkAt: at(5), ...over });
  const links = (destinations: DestinationStatus[]) => bannerOf({ jobs: [], runs: [], activity: {}, usage: null, destinations, now: NOW }).links;

  it('shows "NEURO: not reached" when the last try failed, with why and when it last got through', () => {
    const [link] = links([status({ reached: false, why: "couldn't connect (ECONNREFUSED)", lastOkAt: new Date(2026, 11, 12, 13, 40).toISOString() })]);
    expect(link?.text).toBe('NEURO: not reached');
    expect(link?.tooltip).toContain("couldn't connect (ECONNREFUSED)");
    expect(link?.tooltip).toContain('last got through 13:40');
    expect(links([status({ reached: false, why: 'no key', lastOkAt: null })])[0]?.tooltip).toContain('not reached since the app started');
  });

  it('shows nothing while every destination is reached or not tried yet, or with none set', () => {
    expect(links([status(), status({ name: 'NOVA', reached: null, lastOkAt: null })])).toEqual([]);
    expect(links([])).toEqual([]);
    expect(view([]).links).toEqual([]);
  });

  it('names each destination not reached, and a refused settings file', () => {
    const shown = links([status({ reached: false, why: 'x' }), status({ name: 'NOVA', reached: false, why: 'y' }), status({ name: 'destinations.json', kind: 'settings', reached: false, why: 'has a "token" field' })]);
    expect(shown.map((l) => l.text)).toEqual(['NEURO: not reached', 'NOVA: not reached', 'destinations.json: not read']);
    const component = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'Banner.tsx'), 'utf8');
    expect(component).toContain('view.links.map');
    expect(component.indexOf('view.links.map')).toBeLessThan(component.indexOf('className="usage"'));
  });
});
