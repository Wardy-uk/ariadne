// The header's Refresh: one button in the shared header, one reread at a time, never stuck, never Jira.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { singleFlight } from '../../src/app/refresh.js';
import { RefreshButton } from '../../src/app/renderer/RefreshButton.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8');
const mainTsx = (): string => read('src', 'app', 'renderer', 'main.tsx');

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void } {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("the header's Refresh button", () => {
  it('is one button in the shared header, before About, outside the view switch (check 1)', () => {
    const src = mainTsx();
    expect(src.match(/<RefreshButton/g)).toHaveLength(1);
    const open = src.indexOf('<header className="top">');
    const close = src.indexOf('</header>');
    const button = src.indexOf('<RefreshButton');
    const about = src.indexOf("show('about')", open);
    expect(open).toBeGreaterThanOrEqual(0);
    expect(button).toBeGreaterThan(open);
    expect(button).toBeLessThan(close);
    expect(button).toBeLessThan(about);
    expect(about).toBeLessThan(close);
  });

  it('reads Refresh and is enabled when idle, Refreshing… and disabled while busy (check 3)', () => {
    const idle = renderToStaticMarkup(createElement(RefreshButton, { busy: false, onClick: () => {} }));
    expect(idle).toContain('>Refresh<');
    expect(idle).not.toContain('disabled');
    const busy = renderToStaticMarkup(createElement(RefreshButton, { busy: true, onClick: () => {} }));
    expect(busy).toContain('Refreshing…');
    expect(busy).toContain('disabled');
  });

  it("runs main.tsx's load, which rereads through state() (check 2)", () => {
    const src = mainTsx();
    expect(src).toMatch(/singleFlight\(\s*load\s*,/);
    const load = src.slice(src.indexOf('const load = useCallback'), src.indexOf('const refresh ='));
    expect(load).toContain('window.workLoop.state()');
    expect(load).toContain('setState(s)');
    expect(src).toMatch(/<RefreshButton busy=\{refreshing\} onClick=\{\(\) => void refresh\(\)\} \/>/);
  });

  it('never reads Jira and never changes the view (checks 5 and 6)', () => {
    const src = mainTsx();
    const wiring = src.slice(src.indexOf('const load = useCallback'), src.indexOf('useEffect('));
    expect(wiring).not.toMatch(/upNext|setView|setJobId/);
    const line = src.split('\n').find((l) => l.includes('<RefreshButton')) ?? '';
    expect(line).not.toMatch(/upNext|setView|setJobId|show\(/);
    for (const file of [read('src', 'app', 'refresh.ts'), read('src', 'app', 'renderer', 'RefreshButton.tsx')]) {
      expect(file).not.toContain('window.workLoop');
      expect(file).not.toContain('upNextRefresh');
    }
  });
});

describe('singleFlight', () => {
  it('runs once per call, busy true then false (check 2)', async () => {
    let runs = 0;
    const busy: boolean[] = [];
    const refresh = singleFlight(async () => {
      runs += 1;
    }, (b) => busy.push(b));
    await refresh();
    expect(runs).toBe(1);
    expect(busy).toEqual([true, false]);
  });

  it('sends no second read while one is in flight, and stays busy until it ends (check 3)', async () => {
    const held = deferred();
    let runs = 0;
    const busy: boolean[] = [];
    const refresh = singleFlight(() => {
      runs += 1;
      return held.promise;
    }, (b) => busy.push(b));
    const first = refresh();
    await refresh();
    expect(runs).toBe(1);
    expect(busy).toEqual([true]);
    held.resolve();
    await first;
    expect(busy).toEqual([true, false]);
    await refresh();
    expect(runs).toBe(2);
  });

  it('a rejected read leaves it enabled, swallows the error, and the next click reads again (check 4)', async () => {
    let runs = 0;
    const busy: boolean[] = [];
    const refresh = singleFlight(() => {
      runs += 1;
      return Promise.reject(new Error('state() failed'));
    }, (b) => busy.push(b));
    await expect(refresh()).resolves.toBeUndefined();
    expect(busy).toEqual([true, false]);
    await refresh();
    expect(runs).toBe(2);
    expect(busy.at(-1)).toBe(false);
  });
});
