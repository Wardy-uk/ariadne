// The approval server's wait: a timeout that is a function read for each card, and the one nudge 5 minutes before it.
// Only setTimeout and clearTimeout are faked, so the real HTTP server runs on; requests go through node:http, not fetch.

import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingApproval } from '../../src/core/job.js';
import { ApprovalServer, type Decision } from '../../src/runner/approvals.js';

const MIN = 60_000;
let servers: ApprovalServer[];

beforeEach(() => {
  servers = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  for (const s of servers) s.close();
  vi.useRealTimers();
});

interface Harness {
  server: ApprovalServer;
  /** The cards shown, in order. */
  shown: PendingApproval[];
  nudged: string[];
  timedOut: { id: string; waitedMs: number }[];
  /** Post a prompt; resolves with the decision once the card is answered or times out. */
  prompt(command: string): Promise<Decision>;
}

async function start(timeout: number | (() => number)): Promise<Harness> {
  const shown: PendingApproval[] = [];
  const nudged: string[] = [];
  const timedOut: { id: string; waitedMs: number }[] = [];
  const server = new ApprovalServer(
    {
      decide: (_job, approval) => Promise.resolve(approval),
      requested: (_job, approval) => {
        shown.push(approval);
        return null;
      },
      timedOut: (_job, approval, waitedMs) => timedOut.push({ id: approval.id, waitedMs }),
      nudge: (_job, approval) => nudged.push(approval.id),
    },
    timeout,
  );
  servers.push(server);
  const port = await server.listen();
  const prompt = (command: string): Promise<Decision> =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/permission/job-1', method: 'POST' }, (res) => {
        let body = '';
        res.on('data', (d: Buffer) => (body += d.toString()));
        res.on('end', () => resolve(JSON.parse(body) as Decision));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command } }));
    });
  return { server, shown, nudged, timedOut, prompt };
}

/** Lets the real server take the request and show the card: only setTimeout is faked, so immediates and I/O run. */
async function shownCount(h: Harness, n: number): Promise<void> {
  for (let i = 0; i < 400 && h.shown.length < n; i++) await new Promise((r) => setImmediate(r));
  expect(h.shown).toHaveLength(n);
}

describe('the nudge', () => {
  it.each([5, 30, 120])('fires once, 5 minutes before a %i-minute timeout, and not again before or after it', async (minutes) => {
    const h = await start(minutes * MIN);
    const decision = h.prompt('npm test');
    await shownCount(h, 1);
    expect(h.nudged).toEqual([]);
    if (minutes > 5) {
      vi.advanceTimersByTime((minutes - 5) * MIN - 1);
      expect(h.nudged).toEqual([]);
      vi.advanceTimersByTime(1);
    } else {
      // A timeout of 5 minutes nudges at once: the timer is 0, so the first tick runs it.
      vi.advanceTimersByTime(0);
    }
    expect(h.nudged).toEqual([h.shown[0]?.id]);
    vi.advanceTimersByTime(5 * MIN - 1);
    expect(h.nudged).toHaveLength(1);
    expect(h.timedOut).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(h.timedOut).toEqual([{ id: h.shown[0]?.id, waitedMs: minutes * MIN }]);
    expect(await decision).toMatchObject({ behavior: 'deny' });
    vi.advanceTimersByTime(240 * MIN);
    expect(h.nudged).toHaveLength(1);
  });

  it('never fires for a card answered first, or one whose hook went away', async () => {
    const h = await start(30 * MIN);
    const decision = h.prompt('npm test');
    await shownCount(h, 1);
    vi.advanceTimersByTime(10 * MIN);
    expect(h.server.answer(h.shown[0]?.id ?? '', true)).toBe(true);
    expect(await decision).toEqual({ behavior: 'allow' });
    vi.advanceTimersByTime(60 * MIN);
    expect(h.nudged).toEqual([]);
    expect(h.timedOut).toEqual([]);
  });

  it('is armed for each card on its own', async () => {
    const h = await start(30 * MIN);
    void h.prompt('one');
    await shownCount(h, 1);
    vi.advanceTimersByTime(10 * MIN);
    void h.prompt('two');
    await shownCount(h, 2);
    vi.advanceTimersByTime(15 * MIN);
    expect(h.nudged).toEqual([h.shown[0]?.id]);
    vi.advanceTimersByTime(10 * MIN);
    expect(h.nudged).toEqual([h.shown[0]?.id, h.shown[1]?.id]);
  });

  it('has nothing to warn of when the wait is under 5 minutes', async () => {
    const h = await start(2 * MIN);
    void h.prompt('npm test');
    await shownCount(h, 1);
    vi.advanceTimersByTime(3 * MIN);
    expect(h.nudged).toEqual([]);
    expect(h.timedOut).toHaveLength(1);
  });
});

describe('the timeout as a function', () => {
  it('is read for each card, so changing the value changes how long the next card waits', async () => {
    let minutes = 10;
    const h = await start(() => minutes * MIN);
    const first = h.prompt('one');
    await shownCount(h, 1);
    vi.advanceTimersByTime(10 * MIN);
    expect(h.timedOut).toHaveLength(1);
    expect(await first).toMatchObject({ behavior: 'deny' });

    minutes = 45;
    expect(h.server.timeoutMs).toBe(45 * MIN);
    void h.prompt('two');
    await shownCount(h, 2);
    vi.advanceTimersByTime(44 * MIN);
    expect(h.timedOut).toHaveLength(1);
    // The first card nudged at 5 minutes of its 10; the second at 40 of its 45.
    expect(h.nudged).toEqual([h.shown[0]?.id, h.shown[1]?.id]);
    vi.advanceTimersByTime(1 * MIN);
    expect(h.timedOut).toEqual([
      { id: h.shown[0]?.id, waitedMs: 10 * MIN },
      { id: h.shown[1]?.id, waitedMs: 45 * MIN },
    ]);
  });

  it('keeps a card to the value it was shown with when the setting changes meanwhile', async () => {
    let minutes = 30;
    const h = await start(() => minutes * MIN);
    void h.prompt('one');
    await shownCount(h, 1);
    minutes = 5;
    vi.advanceTimersByTime(25 * MIN);
    expect(h.nudged).toHaveLength(1);
    vi.advanceTimersByTime(5 * MIN);
    expect(h.timedOut).toEqual([{ id: h.shown[0]?.id, waitedMs: 30 * MIN }]);
  });

  it('still takes a fixed number', async () => {
    const h = await start(20 * MIN);
    void h.prompt('one');
    await shownCount(h, 1);
    vi.advanceTimersByTime(20 * MIN);
    expect(h.timedOut).toEqual([{ id: h.shown[0]?.id, waitedMs: 20 * MIN }]);
    expect(h.server.timeoutMs).toBe(20 * MIN);
  });
});
