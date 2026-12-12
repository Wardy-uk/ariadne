import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BANNER_EMPTY, BANNER_STAGES, bannerOf } from '../../src/app/banner.js';
import { type Job, createJob } from '../../src/core/job.js';
import { displayTitle } from '../../src/core/title.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const MIN = 60_000;
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * MIN).toISOString();

const job = (id: string, over: Partial<Job> = {}, createdMinutesAgo = 60): Job => ({
  ...createJob({ id, request: `Request of ${id}`, kind: 'build', repoPath: 'C:/r/x', baseBranch: 'main' }, at(createdMinutesAgo)),
  ...over,
});
const approval = { id: 'a1', tool: 'Bash', summary: 'npm install' };

describe('bannerOf', () => {
  it('gives one chip per job neither in Done nor cleared, oldest first', () => {
    const jobs = [
      job('cleared', { stage: 'building', step: 'build', cleared: { at: at(1), auto: false } }, 5),
      job('done', { stage: 'done' }, 10),
      job('building', { stage: 'building', step: 'build', running: true }, 20),
      job('queued', {}, 30),
    ];
    expect(bannerOf(jobs, NOW).chips.map((c) => c.id)).toEqual(['queued', 'building']);
  });

  it("titles a chip with the job's short title and gives its id", () => {
    const ticket = job('t', { ticketKey: 'ND-615', title: 'ND-615 · Short titles on cards' });
    const free = job('f', { request: 'Put a banner across the top of the window' }, 30);
    const chips = bannerOf([ticket, free], NOW).chips;
    expect(chips.map((c) => [c.id, c.title])).toEqual([
      ['t', displayTitle(ticket)],
      ['f', displayTitle(free)],
    ]);
    expect(chips[0]?.title).toBe('ND-615 · Short titles on cards');
  });

  it("takes its state from the card's: running, waiting on an approval, failed, idle", () => {
    const chips = bannerOf(
      [
        job('run', { stage: 'building', step: 'build', running: true }, 40),
        job('ask', { stage: 'building', step: 'build', running: true, approvals: [approval] }, 30),
        job('stop', { stage: 'building', step: 'build', stopped: { reason: 'crashed' } }, 20),
        job('slot', {}, 10),
      ],
      NOW,
    ).chips;
    expect(chips.map((c) => [c.id, c.state])).toEqual([
      ['run', 'running'],
      ['ask', 'waiting'],
      ['stop', 'failed'],
      ['slot', 'idle'],
    ]);
  });

  it("places a job on the board's columns without Done", () => {
    expect(BANNER_STAGES.map((s) => s.label)).toEqual(['Queued', 'Understanding', 'Plan', 'Building', 'Independent review', 'PR']);
    const chips = bannerOf(
      [job('q', {}, 30), job('b', { stage: 'building', step: 'build', running: true }, 20), job('p', { stage: 'pr' }, 10)],
      NOW,
    ).chips;
    expect(chips.map((c) => [c.id, c.stageIndex, c.stageCount, c.stageLabel])).toEqual([
      ['q', 0, 6, 'Queued'],
      ['b', 3, 6, 'Building'],
      ['p', 5, 6, 'PR'],
    ]);
  });

  it('says nothing is running when no job is active, and nothing otherwise', () => {
    expect(bannerOf([], NOW)).toEqual({ chips: [], note: BANNER_EMPTY });
    expect(BANNER_EMPTY).toBe('Nothing is running.');
    const onlyOld = [job('d', { stage: 'done' }), job('c', { stage: 'plan', cleared: { at: at(1), auto: true } })];
    expect(bannerOf(onlyOld, NOW)).toEqual({ chips: [], note: BANNER_EMPTY });
    expect(bannerOf([job('q')], NOW).note).toBeNull();
  });

  it("is mounted under the header, outside the view switch, and a chip opens the job's screen", () => {
    // No renderer harness here: read the window's source, as userdata.test.ts does for main.ts.
    const main = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'main.tsx'), 'utf8');
    const banner = main.indexOf('<Banner jobs={state.jobs} now={now} open={setJobId} />');
    expect(banner, 'main.tsx mounts the banner, its clicks opening the job').toBeGreaterThan(main.indexOf('</header>'));
    expect(banner).toBeLessThan(main.indexOf('{job ? ('));
    expect(main.match(/<Banner /g)).toHaveLength(1);
    const component = readFileSync(join(ROOT, 'src', 'app', 'renderer', 'Banner.tsx'), 'utf8');
    expect(component).toContain('onClick={() => open(chip.id)}');
  });

  it('puts the stage, what is happening and how long in its tooltip, with the job id', () => {
    const chip = bannerOf([job('b', { stage: 'building', step: 'build', running: true, stageSince: at(6) })], NOW).chips[0];
    expect(chip?.inStageMs).toBe(6 * MIN);
    expect(chip?.tooltip).toBe('Request of b\nBuilding · Build: running · 6 min\nb');
    expect(chip?.label).toBe('Request of b: Building · Build: running · 6 min');
  });
});
