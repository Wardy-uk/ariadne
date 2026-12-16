// The app quits while the chat's first reply is coming: claude has already started the session, so the next app
// session must resume it, not start it again with the same --session-id.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MODEL_DEFAULTS } from '../../src/core/models.js';
import { Chat } from '../../src/runner/chat.js';
import { exec } from '../../src/runner/exec.js';
import { Store } from '../../src/store/store.js';

vi.setConfig({ testTimeout: 30_000 });

const FAKE = resolve('test/runner/fake-claude.mjs');

let root: string;
let data: string;
let state: string;
let store: Store;
let chats: Chat[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'chat-stop-'));
  data = join(root, 'data');
  state = join(root, 'fake');
  mkdirSync(data, { recursive: true });
  mkdirSync(state, { recursive: true });
  store = new Store(join(root, 'jobs.sqlite'));
  chats = [];
});

afterEach(() => {
  for (const c of chats) c.stop();
  store.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function makeChat(script: Record<string, object[]>): Chat {
  const chat = new Chat({
    dataDir: data,
    store,
    claude: () => ({ file: process.execPath, args: [FAKE], version: '9.9.9' }),
    exec,
    env: { ...process.env, FAKE_STATE: state, FAKE_SCRIPT: JSON.stringify(script) },
    modelSettings: () => MODEL_DEFAULTS,
    projects: () => ({ projects: [], errors: [] }),
    jobFile: () => null,
  });
  chats.push(chat);
  return chat;
}

const runsLog = (): { sessionId: string; resume: boolean; argv: string[] }[] =>
  existsSync(join(state, 'runs.log'))
    ? readFileSync(join(state, 'runs.log'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { sessionId: string; resume: boolean; argv: string[] })
    : [];

it('resumes the session claude started, after the app quit mid-way through the first reply', async () => {
  const first = makeChat({ chat: [{ sleepMs: 3000, reply: 'slow' }] });
  const turn = first.send('hello');
  // Wait until claude has started the session (init sent, its session saved), then quit the app.
  const sessions = join(state, 'sessions');
  for (let i = 0; i < 200 && !(existsSync(sessions) && runsLog().length > 0); i++) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 200));
  first.stop();
  await turn;
  const started = runsLog()[0]?.sessionId;
  expect(existsSync(join(sessions, started ?? 'none'))).toBe(true);

  // The app starts again: the conversation is loaded, and the next turn goes on the session claude already has.
  const second = makeChat({ chat: [{ reply: 'again' }] });
  await second.send('are you there?');
  const runs = runsLog();
  expect(runs).toHaveLength(2);
  expect(runs[1]?.sessionId).toBe(started);
  // claude refuses `--session-id` for an id it already has ("already in use"), so this must be --resume.
  expect(runs[1]?.argv).not.toContain('--session-id');
  expect(runs[1]?.resume).toBe(true);
});
