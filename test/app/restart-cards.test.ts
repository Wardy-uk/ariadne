// Force restart now on the cards that restart ARIADNE: the "Restart ARIADNE with <sha>?" deploy card (asking and
// failed) and Restart to install while it waits for running steps. The repo's tests draw statically with no click
// harness, so what a click sends is held by the source: each button only opens the question, and only the question's
// Yes calls out (checked below on the source text).

import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { forceInstallQuestion, forceRestartQuestion } from '../../src/app/board.js';
import { UpdateNote } from '../../src/app/renderer/UpdateNote.js';
import { WaitPanel } from '../../src/app/renderer/WaitPanel.js';
import type { UpdateState, UpdateView } from '../../src/core/appupdate.js';
import { type Deploy, type Job, createJob } from '../../src/core/job.js';

const AT = '2026-12-18T10:00:00.000Z';
const job = (over: Partial<Job> = {}): Job => ({ ...createJob({ id: 'job-7', request: 'Restart the app', kind: 'build', repoPath: 'C:/r/x', baseBranch: 'main' }, AT), ...over });
const deploy = (over: Partial<Deploy> = {}): Deploy => ({
  sha: '1a2b3c4d5e6f1a2b3c4d5e6f1a2b3c4d5e6f1a2b',
  repo: 'ariadne',
  restart: true,
  state: 'asking',
  steps: [{ line: 'restart-self', state: 'pending', output: null }],
  log: null,
  error: null,
  waitingFor: null,
  ...over,
});
const card = (d: Deploy): string => renderToStaticMarkup(createElement(WaitPanel, { job: job({ deploy: d }), item: { kind: 'deploy', deploy: d }, repos: [] }));
const note = (state: UpdateState): string =>
  renderToStaticMarkup(createElement(UpdateNote, { update: { state, source: 'o/r', sourceError: null, checkedAt: null, current: '0.1.0' } satisfies UpdateView }));

describe('the restart deploy card', () => {
  it.each([
    ['asking', deploy()],
    ['failed', deploy({ state: 'failed', error: 'run bash deploy.sh failed' })],
  ])('has Force restart now beside the other answers when %s', (_, d) => {
    const html = card(d);
    expect(html).toContain('>Force restart now</button>');
    expect(html).toContain('>Not now</button>');
    // The button only opens the question: nothing is asked of the user's Yes until it is open.
    expect(html).not.toContain(forceRestartQuestion);
    expect(html).not.toContain('Yes, force restart');
  });

  it('has none on a deploy card that does not restart ARIADNE', () => {
    const html = card(deploy({ restart: false, steps: [{ line: 'ff-trunk', state: 'pending', output: null }] }));
    expect(html).not.toContain('Force restart now');
  });

  it('asks the one question, with no step named, in the deploy card and Restart to install', () => {
    expect(forceRestartQuestion).toBe(
      'Force restart now? The deploy runs, then ARIADNE stops any step still running (each comes back stopped with Resume, its work kept) and restarts.',
    );
    expect(forceInstallQuestion).toContain('stops the running steps');
  });

  it('sends a forced answer only from the question\'s Yes', () => {
    const source = readFileSync(new URL('../../src/app/renderer/WaitPanel.tsx', import.meta.url), 'utf8');
    expect(source.match(/force: true/g)).toHaveLength(1);
    const at = source.indexOf('force: true');
    expect(source.slice(Math.max(0, at - 120), at)).toContain("'Yes, force restart'");
    expect(source).toContain('setForcing(true)');
  });
});

describe('Restart to install', () => {
  it('offers Force restart now with the count while it waits for running steps', () => {
    const html = note({ kind: 'waiting', version: '0.2.0', running: 2 });
    expect(html).toContain('>Force restart now (stops 2 running steps)</button>');
    expect(note({ kind: 'waiting', version: '0.2.0', running: 1 })).toContain('>Force restart now (stops 1 running step)</button>');
    expect(html).not.toContain(forceInstallQuestion);
  });

  it.each<UpdateState>([
    { kind: 'ready', version: '0.2.0' },
    { kind: 'installing', version: '0.2.0' },
    { kind: 'install-failed', version: '0.2.0', log: 'C:/data/logs/update.log' },
  ])('has none in %o', (state) => {
    expect(note(state)).not.toContain('Force restart now');
  });

  it("calls restartNow('update') only from the question's Yes", () => {
    const source = readFileSync(new URL('../../src/app/renderer/UpdateNote.tsx', import.meta.url), 'utf8');
    expect(source.match(/restartNow\('update'\)/g)).toHaveLength(1);
    expect(source.slice(source.indexOf('forcing ?'))).toContain("restartNow('update')");
    expect(source).toContain('setForcing(true)');
  });
});
