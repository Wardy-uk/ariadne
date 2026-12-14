// Add a repo's login result (check 12): the steps, a terminal button and Check again, and nothing saying "Added".
// There is no DOM here: the screens are drawn to markup, and the one without hooks is walked as a tree to press buttons.

import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AddRepoResult, WorkLoopApi } from '../../src/app/api.js';
import { ApiProvider, WaitPanel, waitItems } from '../../src/app/screens.js';
import { AddRepo, LoginSteps } from '../../src/app/renderer/AddRepo.js';
import { GitLoginTerminal } from '../../src/app/renderer/GitLoginTerminal.js';
import { loginMessage, loginParts } from '../../src/core/gitlogin.js';
import { createJob } from '../../src/core/job.js';

const URL = 'https://tfs.example.test/tfs/Coll/Proj/_git/Leads';
const PARTS = loginParts(URL, 'origin', 'Leads');
const LOGIN: AddRepoResult = { ok: false, text: loginMessage(URL, 'origin', 'Leads'), login: { path: 'C:/work/Leads', ...PARTS } };

/** A host's API: every call answers null, and `extra` calls are the ones a test watches. */
function api(extra: Partial<WorkLoopApi> = {}): WorkLoopApi {
  return new Proxy({ ...extra } as WorkLoopApi, {
    get: (target, name) => (name in target ? (target as never)[name] : name === 'then' ? undefined : () => Promise.resolve(null)),
  });
}
const inProvider = (a: WorkLoopApi, element: ReactElement): string => renderToStaticMarkup(createElement(ApiProvider, { api: a }, element));

/** Every element in a tree of elements (function components with no hooks are called, to see what they draw). */
function walk(node: ReactNode, out: ReactElement<{ children?: ReactNode; onClick?: () => void; disabled?: boolean }>[] = []): ReactElement<{ children?: ReactNode; onClick?: () => void; disabled?: boolean }>[] {
  if (Array.isArray(node)) {
    for (const n of node) walk(n, out);
  } else if (isValidElement<{ children?: ReactNode }>(node)) {
    out.push(node as never);
    walk(node.props.children, out);
  }
  return out;
}
const textOf = (node: ReactNode): string => (Array.isArray(node) ? node.map(textOf).join('') : typeof node === 'string' || typeof node === 'number' ? String(node) : isValidElement<{ children?: ReactNode }>(node) ? textOf(node.props.children) : '');
const buttons = (tree: ReactElement): Record<string, ReactElement<{ onClick?: () => void; disabled?: boolean }>> =>
  Object.fromEntries(walk(tree).filter((e) => e.type === 'button').map((e) => [textOf(e.props.children), e]));

describe('Add a repo shown a login result', () => {
  const draw = (): string =>
    inProvider(api({ openRepoTerminal: () => Promise.resolve(null) }), createElement(AddRepo, { inTab: true, initialSaid: LOGIN }));

  it("renders the lead and each step worded for the remote's host, a terminal button and Check again", () => {
    const html = draw();
    expect(html).toContain('git has no saved login for https://tfs.example.test (the remote of Leads)');
    expect(html).toContain('<ol>');
    for (const step of PARTS.steps) expect(html).toContain(step.replace(/`/g, '`').replace(/&/g, '&amp;').replace(/'/g, '&#x27;'));
    expect(html).toContain('credential.https://tfs.example.test.provider generic');
    expect(html).toContain('git ls-remote --symref origin HEAD');
    expect(html).toContain('Open a terminal here');
    expect(html).toContain('Check again');
  });

  it("doesn't show the repo as added", () => {
    const html = draw();
    expect(html).not.toMatch(/Added |Cloned /);
    expect(html).not.toContain('class="muted wide"');
  });

  it('shows a reason that is not a login problem as plain text, with no steps and no terminal button', () => {
    const html = inProvider(api(), createElement(AddRepo, { inTab: true, initialSaid: { ok: false, text: "can't reach https://tfs.example.test (the remote of Leads): Could not resolve host" } }));
    expect(html).toContain("can&#x27;t reach https://tfs.example.test");
    expect(html).not.toContain('Open a terminal here');
    expect(html).not.toContain('<ol>');
  });

  it("Open a terminal here calls the host with the repo's folder; Check again adds the folder again", () => {
    const open = vi.fn();
    const check = vi.fn();
    const tree = LoginSteps({ login: PARTS, busy: false, canCheck: true, onOpen: open, onCheck: check, said: null });
    const pressed = buttons(tree);
    pressed['Open a terminal here']?.props.onClick?.();
    pressed['Check again']?.props.onClick?.();
    expect(open).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('Check again is greyed while the fields are not filled in or it is working, and no terminal button where the host cannot open one', () => {
    const base = { login: PARTS, onOpen: null, onCheck: () => {}, said: null };
    expect(buttons(LoginSteps({ ...base, busy: false, canCheck: false }))['Check again']?.props.disabled).toBe(true);
    expect(buttons(LoginSteps({ ...base, busy: true, canCheck: true }))['Check again']?.props.disabled).toBe(true);
    expect(buttons(LoginSteps({ ...base, busy: false, canCheck: true }))['Check again']?.props.disabled).toBe(false);
    expect(Object.keys(buttons(LoginSteps({ ...base, busy: false, canCheck: true })))).toEqual(['Check again']);
  });
});

describe('a job stopped on git\'s login', () => {
  const stopped = (reason: string) => {
    const job = { ...createJob({ id: 'job-1', request: 'Fix the lead form', kind: 'build', repoPath: 'C:/r/leads', baseBranch: 'main' }, '2026-12-14T10:00:00.000Z'), stage: 'building' as const, step: 'build' as const, stopped: { reason } };
    const [item] = waitItems(job);
    if (!item) throw new Error('no wait');
    return { job, item };
  };

  it('shows the login message and an Open a terminal in the repo button', () => {
    const { job, item } = stopped(loginMessage(URL, 'origin', 'leads'));
    const html = inProvider(api({ openRepoTerminal: () => Promise.resolve(null) }), createElement(WaitPanel, { job, item, repos: [] }));
    expect(html).toContain('git has no saved login for https://tfs.example.test');
    expect(html).toContain('Open a terminal in the repo');
    expect(html).toContain('Resume');
    expect(html).not.toContain('set &quot;trunk&quot;');
  });

  it('has no terminal button for any other reason', () => {
    const { job, item } = stopped('build failed: the tests failed');
    expect(inProvider(api({ openRepoTerminal: () => Promise.resolve(null) }), createElement(WaitPanel, { job, item, repos: [] }))).not.toContain('Open a terminal');
  });

  it('has none in a host that cannot open a terminal, or with no repo', () => {
    const message = loginMessage(URL, 'origin', 'leads');
    expect(inProvider(api(), createElement(GitLoginTerminal, { reason: message, path: 'C:/r/leads' }))).toContain('Open a terminal in the repo');
    const bare = new Proxy({} as WorkLoopApi, { get: (_t, name) => (name === 'then' ? undefined : name === 'openRepoTerminal' ? undefined : () => Promise.resolve(null)) });
    expect(inProvider(bare, createElement(GitLoginTerminal, { reason: message, path: 'C:/r/leads' }))).toBe('');
    expect(inProvider(api(), createElement(GitLoginTerminal, { reason: message, path: '' }))).toBe('');
  });
});
