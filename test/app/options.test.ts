import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { MODEL_DEFAULTS } from '../../src/core/models.js';
import { PAUSE_SETTING } from '../../src/core/pause.js';
import { SIZE_DEFAULTS, SIZE_LABEL, THEME_CHOICES, themeOf, dollars, optionsRowsOf, pauseInputOf, settingsOfRows, sizeInputOf, sizeRowsOf, todayCostOf, todayLine } from '../../src/app/options.js';
import { readPauseSettings, savePauseMinutes } from '../../src/runner/settings.js';

describe('the Options screen (check 6)', () => {
  it('lists one row per step, with its model and effort, showing the defaults when nothing is saved', () => {
    const rows = optionsRowsOf(null);
    expect(rows.map((r) => [r.name, r.model, r.effort])).toEqual([
      ['Understand', 'sonnet', 'medium'],
      ['Plan', 'opus', 'high'],
      ['Build', 'sonnet', 'high'],
      ['Independent review', 'opus', 'high'],
      ['Review (lean job)', 'sonnet', 'medium'],
      ['Review (low risk)', 'sonnet', 'medium'],
      ['Fix', 'sonnet', 'high'],
      ['Review again', 'sonnet', 'medium'],
      ['Bring up to date', 'sonnet', 'medium'],
      ['Plan the phase', 'sonnet', 'medium'],
      ['Chat', 'sonnet', 'medium'],
    ]);
    expect(rows.every((r) => !r.changed)).toBe(true);
  });

  it('shows saved settings, marks a row that differs from the defaults, and sends rows back as settings', () => {
    const rows = optionsRowsOf({ ...MODEL_DEFAULTS, review: { model: 'sonnet', effort: 'low' } });
    expect(rows.find((r) => r.step === 'review')).toMatchObject({ model: 'sonnet', effort: 'low', changed: true });
    expect(settingsOfRows([{ step: 'review', model: ' sonnet ', effort: 'low' }])).toEqual({ review: { model: 'sonnet', effort: 'low' } });
  });

  it('is reached from the header, and saves through saveModels', () => {
    const main = readFileSync('src/app/renderer/main.tsx', 'utf8');
    expect(main).toContain("onClick={() => show('options')}");
    expect(main).toContain('<Options view={state.models}');
    expect(readFileSync('src/app/renderer/Options.tsx', 'utf8')).toContain('api.saveModels(settingsOfRows(rows))');
  });
});

describe("the header's total today (check 19)", () => {
  const midnight = '2026-12-13T00:00:00.000Z';

  it('sums the cost of runs ended since midnight, leaving out runs before it and runs with no cost', () => {
    const runs = [
      { id: 1, sessionId: 'a', endedAt: '2026-12-12T23:59:00.000Z', costUsd: 5 },
      { id: 2, sessionId: 'b', endedAt: '2026-12-13T09:00:00.000Z', costUsd: 1.25 },
      { id: 3, sessionId: 'c', endedAt: '2026-12-13T10:00:00.000Z', costUsd: null },
      { id: 4, sessionId: 'd', endedAt: '2026-12-13T11:00:00.000Z', costUsd: 2.5 },
      { id: 5, sessionId: 'e', endedAt: null, costUsd: 9 },
    ];
    expect(todayCostOf(runs, midnight)).toBe(3.75);
    expect(todayLine(todayCostOf(runs, midnight))).toBe('Today $3.75');
    expect(dollars(0)).toBe('$0.00');
  });

  it("counts a resumed run's own share: claude reports a resumed session's running total", () => {
    const runs = [
      // Built yesterday ($6), resumed today for fix: claude reports $8 for the session, $2 of it today's.
      { id: 1, sessionId: 'B', endedAt: '2026-12-12T22:00:00.000Z', costUsd: 6 },
      { id: 2, sessionId: 'B', endedAt: '2026-12-13T08:00:00.000Z', costUsd: 8 },
      { id: 3, sessionId: 'R', endedAt: '2026-12-13T09:00:00.000Z', costUsd: 1 },
    ];
    expect(todayCostOf(runs, midnight)).toBe(3);
  });

  it('is shown in the header', () => {
    expect(readFileSync('src/app/renderer/main.tsx', 'utf8')).toContain('{todayLine(state.todayCostUsd)}');
    expect(readFileSync('src/app/main.ts', 'utf8')).toContain('todayCostOf(jobs.flatMap((id) => store.runsFor(id)), midnight)');
  });
});

describe('the Options screen: pause a step after a permission prompt waits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ariadne-options-'));
  afterEach(() => rmSync(join(dir, 'settings.json'), { force: true }));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // main.ts's handler is savePauseMinutes; its view is readPauseSettings.
  const save = (text: string): string | null => {
    const input = pauseInputOf(text);
    return 'error' in input ? input.error : savePauseMinutes(dir, input.minutes);
  };

  it('refuses 4, 121 and anything not whole minutes, saying the range, and saves nothing', () => {
    for (const text of ['4', '121', '2.5', '', 'abc', '-1', '0', '1e2']) expect(pauseInputOf(text), text).toEqual({ error: expect.stringContaining('5 to 120') });
    for (const text of ['4', '121']) expect(save(text)).toContain('5 to 120');
    expect(existsSync(join(dir, 'settings.json'))).toBe(false);
  });

  it('saves 60, and the view then shows 60', () => {
    expect(pauseInputOf(' 60 ')).toEqual({ minutes: 60 });
    expect(save('60')).toBeNull();
    expect(readPauseSettings(dir)).toEqual({ minutes: 60, note: null });
  });

  it('shows the note when settings.json was edited out of range', () => {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ pauseAfterMinutes: 500 }));
    const view = { rows: optionsRowsOf(null), error: null, pause: readPauseSettings(dir) };
    expect(view.pause).toEqual({ minutes: 120, note: 'settings.json said 500: using 120 (5 to 120)' });
  });

  it('is on the screen with its range, saved through savePause, and the main process builds the view from settings.json', () => {
    const screen = readFileSync('src/app/renderer/Options.tsx', 'utf8');
    expect(screen).toContain('api.savePause(input.minutes)');
    expect(screen).toContain('PAUSE_SETTING');
    expect(screen).toContain('view.pause.note');
    expect(readFileSync('src/app/main.ts', 'utf8')).toContain('savePauseMinutes(dataDir, minutes)');
    expect(readFileSync('src/app/main.ts', 'utf8')).toContain('approvalTimeoutMs: () => pauseTimeoutMs(dataDir)');
    expect(PAUSE_SETTING).toBe('Pause a step after a permission prompt waits');
  });
});

describe('the Options screen: Size limits per project (check 8)', () => {
  const view = { projects: ['Alpha', 'Beta', 'Gamma'], saved: { alpha: { files: 12, lines: null }, Beta: { repos: 2 } }, notes: [] };

  it('lists a row per project: a number as text, null as No limit, a missing field as an empty box', () => {
    const rows = sizeRowsOf(view);
    expect(rows.map((r) => r.project)).toEqual(['Alpha', 'Beta', 'Gamma']);
    expect(rows[0]).toEqual({ project: 'Alpha', files: { text: '12', none: false }, lines: { text: '', none: true }, repos: { text: '', none: false } });
    expect(rows[1]?.repos).toEqual({ text: '2', none: false });
    expect(rows[2]).toEqual({ project: 'Gamma', files: { text: '', none: false }, lines: { text: '', none: false }, repos: { text: '', none: false } });
    expect(sizeRowsOf({ projects: [], saved: {}, notes: [] })).toEqual([]);
  });

  it('shows the built-in value as the placeholder for each field', () => {
    expect(SIZE_DEFAULTS).toEqual({ files: 5, lines: 200, repos: 1 });
    expect(SIZE_LABEL).toEqual({ files: 'Max files', lines: 'Max lines', repos: 'Max repos' });
  });

  it('turns the boxes into the map Save sends: empty is absent, a tick is null, a number is that number', () => {
    expect(sizeInputOf(sizeRowsOf(view))).toEqual({ limits: { Alpha: { files: 12, lines: null }, Beta: { repos: 2 } } });
    const rows = sizeRowsOf(view);
    rows[2] = { ...rows[2]!, files: { text: ' 7 ', none: false }, repos: { text: '99', none: true } };
    expect(sizeInputOf(rows)).toEqual({ limits: { Alpha: { files: 12, lines: null }, Beta: { repos: 2 }, Gamma: { files: 7, repos: null } } });
    expect(sizeInputOf(sizeRowsOf({ projects: ['A'], saved: {}, notes: [] }))).toEqual({ limits: {} });
  });

  it('refuses a non-number or a value below 1, naming the project and field, and sends nothing', () => {
    for (const text of ['abc', '0', '-2', '2.5', '1e2']) {
      const rows = sizeRowsOf(view);
      rows[1] = { ...rows[1]!, lines: { text, none: false } };
      const input = sizeInputOf(rows);
      expect(input, text).toEqual({ error: expect.stringContaining('Beta') });
      expect((input as { error: string }).error, text).toContain('"lines"');
    }
  });

  it('is on the screen with Save and Reset, and the main process builds the view and saves through saveSizeLimits', () => {
    const screen = readFileSync('src/app/renderer/Options.tsx', 'utf8');
    expect(screen).toContain('api.saveSizeLimits(input.limits)');
    expect(screen).toContain('No limit');
    const main = readFileSync('src/app/main.ts', 'utf8');
    expect(main).toContain('readSizeLimits(dataDir)');
    expect(main).toContain('CHANNELS.saveSizeLimits');
  });
});

describe('the Options theme choice', () => {
  it('offers Light, Dark and System in that order, System when the view has none', () => {
    expect(THEME_CHOICES).toEqual([
      { value: 'light', label: 'Light' },
      { value: 'dark', label: 'Dark' },
      { value: 'system', label: 'System' },
    ]);
    expect(themeOf({})).toBe('system');
    expect(themeOf({ theme: 'dark' })).toBe('dark');
    expect(themeOf({ theme: 'light' })).toBe('light');
  });

  it('is three radios that save through api.saveTheme, disabled without it, showing a refusal', () => {
    const tsx = readFileSync('src/app/renderer/Options.tsx', 'utf8');
    expect(tsx).toContain('type="radio"');
    expect(tsx).toContain('THEME_CHOICES.map');
    expect(tsx).toContain('api.saveTheme(value)');
    expect(tsx).toContain('disabled={!api.saveTheme');
    expect(tsx).toMatch(/\{themeError && <p className="error">\{themeError\}<\/p>\}/);
    expect(readFileSync('src/app/preload.ts', 'utf8')).toContain('CHANNELS.saveTheme');
  });
});
