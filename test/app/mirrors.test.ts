// Mirrors in the window (docs/mirrors.md): the card on the board and in Waiting on you, its Retry and Dismiss, the repo's
// Mirrors list with Add and Remove, and Add a repo's "also keep a copy in <remote>". There is no DOM: screens are drawn
// to markup, and the ones without hooks are walked as trees to press their buttons.

import { type ReactElement, type ReactNode, createElement, isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AddRepoResult, RepoMirrorsRow, WorkLoopApi } from '../../src/app/api.js';
import { boardOf, waitItems, waitLabel } from '../../src/app/board.js';
import { AddRepo } from '../../src/app/renderer/AddRepo.js';
import { MirrorOfferView, MirrorRow, RepoMirrors, addableOf, hasMirrorSettings } from '../../src/app/renderer/RepoMirrors.js';
import { ApiProvider, WaitPanel } from '../../src/app/screens.js';
import { type Job, type MirrorIssue, createJob } from '../../src/core/job.js';

const T0 = '2026-12-17T09:00:00.000Z';
const PUSH: MirrorIssue = { remote: 'gh', kind: 'push', why: 'could not resolve host', branch: 'work-loop/job-1' };
const DIVERGED: MirrorIssue = { remote: 'gh', kind: 'diverged', why: "gh's main has diverged from azdo's: nothing was pushed. Bring it back in line by hand" };

const done = (issues: MirrorIssue[]): Job => ({
  ...createJob({ id: 'job-1', request: 'Read ND-20 and fix it', kind: 'ticket', ticketKey: 'ND-20', repoPath: 'C:/repo', baseBranch: 'main' }, T0),
  stage: 'done',
  mirrorIssues: issues,
});

/** A host's API: every call answers null, and `extra` calls are the ones a test watches. */
function api(extra: Partial<WorkLoopApi> = {}): WorkLoopApi {
  return new Proxy({ ...extra } as WorkLoopApi, {
    get: (target, name) => (name in target ? (target as never)[name] : name === 'then' ? undefined : () => Promise.resolve(null)),
  });
}
const inProvider = (a: WorkLoopApi, element: ReactElement): string => renderToStaticMarkup(createElement(ApiProvider, { api: a }, element));

type Props = { children?: ReactNode; onClick?: () => void; onChange?: (e: unknown) => void; disabled?: boolean; type?: string };
function walk(node: ReactNode, out: ReactElement<Props>[] = []): ReactElement<Props>[] {
  if (Array.isArray(node)) for (const n of node) walk(n, out);
  else if (isValidElement<Props>(node)) {
    out.push(node as never);
    walk(node.props.children, out);
  }
  return out;
}
const textOf = (node: ReactNode): string => (Array.isArray(node) ? node.map(textOf).join('') : typeof node === 'string' || typeof node === 'number' ? String(node) : isValidElement<Props>(node) ? textOf(node.props.children) : '');
const buttons = (tree: ReactElement): Record<string, ReactElement<Props>> =>
  Object.fromEntries(walk(tree).filter((e) => e.type === 'button').map((e) => [textOf(e.props.children), e]));

describe('the mirror card', () => {
  it('is a wait item on the job, labelled with its words, in Waiting on you and on the card', () => {
    const job = done([PUSH]);
    const item = waitItems(job).find((i) => i.kind === 'mirror');
    expect(item).toBeDefined();
    expect(item && waitLabel(item)).toBe('Mirror to gh failed: could not resolve host');
    // The board puts the job in Done with the card's label as its wait.
    const card = boardOf([job], Date.parse(T0)).columns.find((c) => c.stage === 'done')?.cards[0];
    expect(card?.wait).toBe('Mirror to gh failed: could not resolve host');
  });

  it('a job with no issue shows none', () => {
    expect(waitItems(done([])).some((i) => i.kind === 'mirror')).toBe(false);
  });

  it('a diverged one says its trunk has diverged and nothing was pushed', () => {
    const item = waitItems(done([DIVERGED])).find((i) => i.kind === 'mirror');
    expect(item && waitLabel(item)).toBe("Mirror gh's trunk has diverged: nothing was pushed");
  });

  const panel = (issue: MirrorIssue): string => {
    const job = done([issue]);
    const item = waitItems(job).find((i) => i.kind === 'mirror');
    if (!item) throw new Error('no mirror item');
    return inProvider(api(), createElement(WaitPanel, { job, item, repos: [] }));
  };

  it('a failed push offers Retry and Dismiss, and says it is never forced', () => {
    const html = panel(PUSH);
    expect(html).toContain('Mirror to gh failed: could not resolve host');
    expect(html).toContain('>Retry<');
    expect(html).toContain('>Dismiss<');
    expect(html).toContain('never forced');
  });

  it('a diverged trunk offers Dismiss and no Retry, and says what to do', () => {
    const html = panel(DIVERGED);
    expect(html).toContain('>Dismiss<');
    expect(html).not.toContain('>Retry<');
    expect(html).toContain('Bring it back in line by hand');
  });
});

const ROW: RepoMirrorsRow = { name: 'nova', path: 'C:/r/nova', prRemote: 'azdo', mirrors: ['github'], otherRemotes: ['github', 'origin'], error: null };

describe("the repo's Mirrors list", () => {
  it('shows the mirrors with Remove, and a select of the checkout\'s other remotes that are not mirrors yet, with Add', () => {
    expect(addableOf(ROW)).toEqual(['origin']);
    const html = inProvider(api({ repoMirrors: async () => [ROW], setRepoMirrors: async () => null }), createElement(RepoMirrors, { initial: [ROW] }));
    expect(html).toContain('<h3>Mirrors</h3>');
    expect(html).toContain('nova');
    expect(html).toContain('PRs and branches go to azdo');
    expect(html).toContain('Mirror: github');
    expect(html).toContain('Remove github');
    expect(html).toContain('Also keep a copy in');
    expect(html).toContain('<option value="origin"');
    expect(html).not.toContain('<option value="github"');
    expect(html).toContain('Add mirror');
  });

  it('Add and Remove call back with the remote', () => {
    const onAdd = vi.fn();
    const onRemove = vi.fn();
    const tree = MirrorRow({ row: ROW, chosen: '', onChoose: () => {}, onAdd, onRemove, busy: false });
    const pressed = buttons(tree);
    pressed['Add mirror']?.props.onClick?.();
    pressed['Remove github']?.props.onClick?.();
    expect(onAdd).toHaveBeenCalledWith('origin');
    expect(onRemove).toHaveBeenCalledWith('github');
  });

  it('the select\'s own choice is what Add sends', () => {
    const onAdd = vi.fn();
    const row = { ...ROW, mirrors: [], otherRemotes: ['github', 'origin'] };
    const tree = MirrorRow({ row, chosen: 'origin', onChoose: () => {}, onAdd, onRemove: () => {}, busy: false });
    buttons(tree)['Add mirror']?.props.onClick?.();
    expect(onAdd).toHaveBeenCalledWith('origin');
  });

  it('a repo with no mirrors and no other remote is left out; a host without the calls shows nothing', () => {
    const bare: RepoMirrorsRow = { name: 'tally', path: 'C:/r/tally', prRemote: 'origin', mirrors: [], otherRemotes: [], error: null };
    expect(hasMirrorSettings(bare)).toBe(false);
    expect(hasMirrorSettings(ROW)).toBe(true);
    expect(inProvider(api({ repoMirrors: async () => [bare], setRepoMirrors: async () => null }), createElement(RepoMirrors, { initial: [bare] }))).toBe('');
    expect(inProvider(api(), createElement(RepoMirrors, { initial: [ROW] }))).toContain('Mirrors');
    // (The stand-in API answers every call, so the check for a missing call is the host's own: no `repoMirrors`.)
    const noCalls = { ...api(), repoMirrors: undefined, setRepoMirrors: undefined } as unknown as WorkLoopApi;
    expect(inProvider(noCalls, createElement(RepoMirrors, { initial: [ROW] }))).toBe('');
  });

  it("a repo whose mirrors setting doesn't read shows why", () => {
    const html = inProvider(api({ repoMirrors: async () => [], setRepoMirrors: async () => null }), createElement(RepoMirrors, { initial: [{ ...ROW, mirrors: [], error: 'mirrors in repos.json is "x": it must be a list' }] }));
    expect(html).toContain('mirrors in repos.json is');
  });
});

describe('Add a repo offers a mirror', () => {
  const added = (over: Partial<AddRepoResult> = {}): AddRepoResult => ({ ok: true, text: 'Added nova (C:/r/nova) as a business repo.', ...over });
  const draw = (said: AddRepoResult): string =>
    inProvider(api({ setRepoMirrors: async () => null }), createElement(AddRepo, { inTab: true, initialSaid: said }));

  it('a checkout with two remotes shows "also keep a copy in <the other remote>" as a checkbox', () => {
    const html = draw(added({ mirrorOffer: { path: 'C:/r/nova', remotes: ['gh'] } }));
    expect(html).toContain('also keep a copy in gh');
    expect(html).toContain('type="checkbox"');
  });

  it('a checkout with one remote shows no such offer', () => {
    const html = draw(added());
    expect(html).not.toContain('also keep a copy');
    expect(html).not.toContain('type="checkbox"');
  });

  it('a repo that was not added shows none', () => {
    expect(draw({ ok: false, text: 'nope', mirrorOffer: { path: 'C:/r/nova', remotes: ['gh'] } })).not.toContain('also keep a copy');
  });

  it('ticking it sends the mirror, unticking sends the list without it', () => {
    const onToggle = vi.fn();
    const view = MirrorOfferView({ remotes: ['gh', 'bb'], ticked: ['gh'], onToggle, busy: false, said: null });
    const boxes = walk(view).filter((e) => e.type === 'input');
    expect(boxes).toHaveLength(2);
    boxes[0]?.props.onChange?.({ target: { checked: false } });
    boxes[1]?.props.onChange?.({ target: { checked: true } });
    expect(onToggle).toHaveBeenNthCalledWith(1, 'gh', false);
    expect(onToggle).toHaveBeenNthCalledWith(2, 'bb', true);
  });
});
