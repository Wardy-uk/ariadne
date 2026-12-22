// The chat's window: the header link and screen, what it draws, its calls, and that the phone and every card action
// are unchanged by it. The turns themselves are test/runner/chat.test.ts; the masking and the command line are
// test/core/chat.test.ts.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { WorkLoopApi } from '../../src/app/api.js';
import { CHANNELS } from '../../src/app/api.js';
import { optionsRowsOf } from '../../src/app/options.js';
import { applyAction } from '../../src/app/phone.js';
import { Chat, boxKeyOf } from '../../src/app/renderer/Chat.js';
import { ApiProvider } from '../../src/app/renderer/apiContext.js';
import { reportOf } from '../../src/app/report.js';
import type { ChatView } from '../../src/core/chat.js';
import { FEEDBACK_SCREENS } from '../../src/core/feedback.js';
import { MODEL_DEFAULTS, MODEL_STEPS } from '../../src/core/models.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// Line endings normalised: a checkout on Windows may have CRLF.
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');

const AT = '2026-12-16T10:00:00.000Z';

/** An API that records every call, and says what it was asked. */
function recordingApi(extra: Partial<WorkLoopApi> = {}) {
  const calls: string[] = [];
  const api = new Proxy({ ...extra } as WorkLoopApi, {
    get: (target, name) => (name in target ? (target as unknown as Record<string, unknown>)[name as string] : name === 'then' ? undefined : () => (calls.push(String(name)), Promise.resolve(null))),
  });
  return { api, calls };
}

const WITH_CHAT: Partial<WorkLoopApi> = {
  chatState: () => Promise.resolve({ messages: [], busy: false, error: null }),
  chatSend: () => Promise.resolve(null),
  chatNew: () => Promise.resolve(null),
  onChanged: () => () => undefined,
};

const draw = (initial: ChatView | undefined, extra: Partial<WorkLoopApi> = WITH_CHAT): { html: string; calls: string[] } => {
  const { api, calls } = recordingApi(extra);
  const html = renderToStaticMarkup(createElement(ApiProvider, { api }, createElement(Chat, initial ? { initial } : {})));
  return { html, calls };
};

describe('the Chat screen (done-when 1)', () => {
  const view: ChatView = {
    messages: [
      { role: 'user', text: 'what is running?', at: AT },
      { role: 'assistant', text: 'Job-1 (Fix the greeting) is building.', at: AT, tools: ['Read: ./jobs.json', 'Grep: greeting'] },
      { role: 'note', text: 'Started a new session.', at: AT },
    ],
    busy: false,
    error: null,
  };

  it('draws the transcript, each read as a line under its answer, a box, Send and New chat', () => {
    const { html, calls } = draw(view);
    expect(html).toContain('what is running?');
    expect(html).toContain('Job-1 (Fix the greeting) is building.');
    expect(html).toMatch(/<ul class="chat-tools"><li>Read: \.\/jobs\.json<\/li><li>Grep: greeting<\/li><\/ul>/);
    expect(html).toContain('<textarea');
    expect(html).toMatch(/>Send<\/button>/);
    expect(html).toMatch(/>New chat<\/button>/);
    expect(html).toContain('Read-only');
    // Drawing calls nothing: no turn, no new chat.
    expect(calls).toEqual([]);
  });

  it('says Thinking… and greys Send and New chat while a reply is coming', () => {
    const { html } = draw({ ...view, busy: true });
    expect(html).toContain('Thinking…');
    const send = html.slice(html.lastIndexOf('<button', html.indexOf('>Send</button>')), html.indexOf('>Send</button>'));
    const fresh = html.slice(html.lastIndexOf('<button', html.indexOf('>New chat</button>')), html.indexOf('>New chat</button>'));
    expect(send).toContain('disabled');
    expect(fresh).toContain('disabled');
  });

  it('shows why a message could not run, in the chat', () => {
    const { html } = draw({ messages: [{ role: 'user', text: 'hi', at: AT }], busy: false, error: "claude isn't installed: install it from the Setup screen, then send again." });
    expect(html).toContain('class="chat-error"');
    expect(html).toContain("claude isn&#x27;t installed");
  });

  it('says so, and offers no box, in a host with no chat', () => {
    // A plain object: the recording proxy would answer any call, even one the host doesn't have.
    const api = { onChanged: () => () => undefined } as unknown as WorkLoopApi;
    const html = renderToStaticMarkup(createElement(ApiProvider, { api }, createElement(Chat)));
    expect(html).toContain('The chat isn&#x27;t available in this window.');
    expect(html).not.toContain('<textarea');
  });

  it('has a box of six rows or more, whose placeholder says Enter sends and Ctrl+Enter adds a line', () => {
    const { html } = draw(undefined);
    expect(Number(/<textarea[^>]*\srows="(\d+)"/.exec(html)?.[1])).toBeGreaterThanOrEqual(6);
    expect(html).not.toContain('Ctrl+Enter sends');
    expect(html).toContain('Enter sends, Ctrl+Enter for a new line');
  });

  describe('the box\'s keys', () => {
    const plain = { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false };
    const at = (n: number) => ({ start: n, end: n });

    it('sends on Enter', () => {
      expect(boxKeyOf(plain, 'hello', at(5))).toEqual({ do: 'send' });
    });

    it('adds a line break at the caret on Ctrl+Enter and Cmd+Enter, and does not send', () => {
      for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
        expect(boxKeyOf({ ...plain, ...mod }, 'ab', at(1))).toEqual({ do: 'newline', text: 'a\nb', caret: 2 });
      }
    });

    it('replaces a selection with the line break', () => {
      expect(boxKeyOf({ ...plain, ctrlKey: true }, 'abcd', { start: 1, end: 3 })).toEqual({ do: 'newline', text: 'a\nd', caret: 2 });
    });

    it('leaves Shift+Enter, Alt+Enter, other keys and a composing Enter to the browser', () => {
      expect(boxKeyOf({ ...plain, shiftKey: true }, 'ab', at(1))).toBeNull();
      expect(boxKeyOf({ ...plain, altKey: true }, 'ab', at(1))).toBeNull();
      expect(boxKeyOf({ ...plain, key: 'a' }, 'ab', at(1))).toBeNull();
      expect(boxKeyOf({ ...plain, isComposing: true }, 'ab', at(1))).toBeNull();
      expect(boxKeyOf({ ...plain, ctrlKey: true, isComposing: true }, 'ab', at(1))).toBeNull();
    });

    it('is wired to the box, and send refuses blank text and a busy chat', () => {
      const source = read('src', 'app', 'renderer', 'Chat.tsx');
      expect(source).toContain('boxKeyOf(');
      expect(source).toContain("if (message === '' || busy) return;");
    });
  });

  it('wraps a long unbroken string inside its bubble, and the box is no narrower than the transcript', () => {
    const css = read('src', 'app', 'renderer', 'styles.css');
    expect(css).toMatch(/\.chat-msg \{[^}]*min-width: 0/);
    expect(css).toMatch(/\.chat-text \{[^}]*overflow-wrap: anywhere/);
    expect(css).not.toMatch(/\.chat-box \{[^}]*max-width/);
  });

  it('takes its API from the provider, never the window global', () => {
    const source = read('src', 'app', 'renderer', 'Chat.tsx');
    expect(source).toContain('useApi()');
    expect(source).not.toMatch(/window\.workLoop/);
    expect(read('src', 'app', 'screens.ts')).not.toMatch(/Chat/);
  });
});

describe('the window and the app are joined (done-when 1)', () => {
  it('has a Chat link in the header beside Plans, and a view for it', () => {
    const main = read('src', 'app', 'renderer', 'main.tsx');
    expect(main).toMatch(/Plans\s*<\/button>\s*<button type="button" className="nav"[^>]*onClick=\{\(\) => show\('chat'\)\}>\s*Chat\s*<\/button>/);
    expect(main).toMatch(/view === 'chat' \? \(\s*<Chat \/>/);
    expect(main).toContain("import { Chat } from './Chat.js';");
  });

  it('sends the three calls through preload and the main process, which hands them to the one Chat', () => {
    const preload = read('src', 'app', 'preload.ts');
    const main = read('src', 'app', 'main.ts');
    for (const [call, channel] of [
      ['chatState', 'chatState'],
      ['chatSend', 'chatSend'],
      ['chatNew', 'chatNew'],
    ] as const) {
      expect(CHANNELS[channel]).toBe(`work-loop:${channel.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
      expect(preload).toContain(`${call}: `);
      expect(main).toContain(`ipcMain.handle(CHANNELS.${channel}`);
    }
    expect(main.match(/new Chat\(/g)).toHaveLength(1);
    expect(main).toContain("{ name: 'the chat', stop: () => chat.stop() }");
    // The chat is made with reads only: no runner, answers or Jira handle.
    const made = main.slice(main.indexOf('const chat = new Chat('), main.indexOf("/** Nick's answers"));
    expect(made).not.toMatch(/runner|actions|upNext|feedback|setup\b/);
  });

  it('is a screen the Feedback form may say it came from', () => {
    expect(FEEDBACK_SCREENS).toContain('chat');
  });
});

describe('the phone is unchanged (done-when 1)', () => {
  it('reports N1\'s exact keys and nothing about a chat', () => {
    const r = reportOf({ copy: { id: 'c', name: 'n' }, jobs: [], runsOf: () => [], projects: [] });
    expect(Object.keys(r)).toEqual(['copy', 'jobs', 'waits', 'projects', 'repos', 'goals']);
    for (const file of ['report.ts', 'phone.ts', 'actions.ts']) expect(read('src', 'app', file), file).not.toMatch(/chat/i);
    expect(read('src', 'runner', 'destinations.ts')).not.toMatch(/chat/i);
  });

  it('refuses a chat action from the phone, naming the verb, with no job or card touched', async () => {
    const deps = {
      waits: () => [],
      jobs: () => [],
      actions: new Proxy({}, { get: () => () => Promise.reject(new Error('an action was called')) }) as never,
      note: () => undefined,
    };
    for (const verb of ['chat', 'send', 'ask']) {
      for (const target of ['wait', 'job', 'chat']) {
        const r = await applyAction({ id: 1, target, ref: 'job-1', verb, answerId: null, note: 'hello', on: null }, deps);
        expect(r.result, `${target} ${verb}`).toBe('refused');
      }
    }
  });
});

describe('Options has a row for the chat (done-when 10)', () => {
  it('lists Chat last, Sonnet at medium effort by default, and a saved row shows as changed', () => {
    expect(MODEL_STEPS).toContain('chat');
    expect(MODEL_DEFAULTS.chat).toEqual({ model: 'sonnet', effort: 'medium' });
    const rows = optionsRowsOf(null);
    expect(rows[rows.length - 1]).toMatchObject({ step: 'chat', name: 'Chat', model: 'sonnet', effort: 'medium', changed: false });
    const changed = optionsRowsOf({ ...MODEL_DEFAULTS, chat: { model: 'opus', effort: 'high' } });
    expect(changed.find((r) => r.step === 'chat')).toMatchObject({ model: 'opus', effort: 'high', changed: true });
    // Reset to defaults is Options' own: it fills every row from MODEL_DEFAULTS, so the chat's comes back too.
    const options = read('src', 'app', 'renderer', 'Options.tsx');
    expect(options).toMatch(/optionsRowsOf\(null\)/);
  });
});

describe('the docs (done-when 13)', () => {
  const pilot = read('docs', 'pilot.md');
  const section = pilot.slice(pilot.search(/^## \d+\. Chat$/m)).split(/\n## /)[0] ?? '';

  it('docs/pilot.md has a Chat section: what it reads, that it changes nothing yet, and what it will never do', () => {
    expect(pilot).toMatch(/^## \d+\. Chat$/m);
    for (const word of ['Read, Grep and Glob', 'brief.md', 'plan.md', 'findings.md', 'repos.json', 'feedback.json', 'New chat', 'Options', 'Today', 'nothing yet', 'read-only']) {
      expect(section, word).toContain(word);
    }
    for (const never of ['approve or deny a card', 'OK a plan', 'merge', 'deploy', 'Restart now', 'write to Jira', 'delete or clear anything']) {
      expect(section, never).toContain(never);
    }
    expect(section).toContain('[hidden]');
    expect(section).toContain('[email]');
    expect(section).toContain('[phone]');
    expect(section).toMatch(/phone/i);
    expect(section).toMatch(/unchanged/);
    expect(section).toMatch(/Add a job/);
  });

  it('keeps the pilot page to placeholders: no name, org or ticket in the new section', () => {
    expect(section).not.toMatch(/Nick/);
    expect(section).not.toMatch(/Wardy-uk|PropertyTechnology/i);
    expect(section).not.toMatch(/\b[A-Z]{2,}-\d+\b/);
  });

  it("CLAUDE.md's Layout table names the chat files", () => {
    const claude = read('CLAUDE.md');
    for (const name of ['src/core/chat.ts', 'src/runner/chat.ts', 'src/app/renderer/Chat.tsx']) expect(claude, name).toContain(name);
  });
});
