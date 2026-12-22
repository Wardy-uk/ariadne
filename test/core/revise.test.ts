// The follow-up run's lock-down, pure: it resumes the drafting session with Read, Grep and Glob and nothing else, and its
// reply is only ever text (checks 7 and 11).

import { describe, expect, it } from 'vitest';
import { stepArgs } from '../../src/runner/claude.js';
import { REVISE_MARK, reviseArgs, revisePrompt, reviseReply, reviseSettings } from '../../src/core/revise.js';

const args = reviseArgs({ sessionId: 'SESSION-1', model: 'sonnet', effort: 'medium', settingsFile: 'C:/data/settings/job-1-revise.json' });
const after = (flag: string): string | undefined => args[args.indexOf(flag) + 1];

describe('reviseArgs (check 7)', () => {
  it('resumes the drafting session, never starts one, with the step\'s model and effort', () => {
    expect(after('--resume')).toBe('SESSION-1');
    expect(args).not.toContain('--session-id');
    expect(after('--model')).toBe('sonnet');
    expect(after('--effort')).toBe('medium');
  });

  it('has Read, Grep and Glob as its only tools', () => {
    expect(after('--tools')).toBe('Read,Grep,Glob');
    expect(after('--allowedTools')).toBe('Read,Grep,Glob');
    expect(after('--permission-mode')).toBe('dontAsk');
  });

  it('refuses Bash, Edit, Write, WebFetch and PowerShell by name', () => {
    const denied = (after('--disallowedTools') ?? '').split(',');
    for (const tool of ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'PowerShell']) expect(denied).toContain(tool);
  });

  it('loads no method plugin, no laptop settings or hooks, no MCP and no slash commands', () => {
    expect(args).not.toContain('--plugin-dir');
    expect(after('--setting-sources')).toBe('');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--disable-slash-commands');
    expect(after('--settings')).toBe('C:/data/settings/job-1-revise.json');
  });

  it('has a settings file that allows nothing and installs no hook', () => {
    const settings = reviseSettings() as Record<string, unknown> & { permissions: { allow?: string[]; deny: string[] } };
    expect(settings.hooks).toBeUndefined();
    expect(settings.permissions.allow).toBeUndefined();
    const text = JSON.stringify(settings);
    for (const rule of ['Bash', 'twg', 'gh ', 'Edit(', 'Write(']) expect(settings.permissions.allow?.join(' ') ?? '').not.toContain(rule);
    expect(text).not.toContain('PermissionRequest');
    for (const tool of ['Bash', 'Edit', 'Write', 'PowerShell']) expect(settings.permissions.deny).toContain(tool);
  });

  it('leaves stepArgs as it was: no new option, the same disallowed tools (and never the ARIADNE MCP server)', () => {
    const step = stepArgs({ sessionId: 'S', resume: true, settingsFile: 'f.json', strictMcp: true, pluginDir: 'p', model: 'sonnet', effort: 'high' });
    expect(step).toEqual([
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages',
      '--resume', 'S', '--model', 'sonnet', '--effort', 'high', '--permission-mode', 'acceptEdits',
      '--disallowedTools', 'AskUserQuestion,PowerShell,mcp__ariadne__*', '--settings', 'f.json', '--plugin-dir', 'p', '--strict-mcp-config',
    ]);
  });
});

describe('revisePrompt', () => {
  const p = revisePrompt({ ticket: 'ND-7', kind: 'comment' }, 'EDITED text', 'make it shorter');

  it('starts with the mark and holds the text exactly as given and the instruction', () => {
    expect(p.startsWith(`${REVISE_MARK}\n`)).toBe(true);
    expect(p).toContain('<<<\nEDITED text\n>>>');
    expect(p).toContain('make it shorter');
    expect(p).toContain('ND-7');
  });

  it('asks for the whole new text only, and says Nick posts it, not that it was posted', () => {
    expect(p).toContain('whole new text only');
    expect(p).toContain("Don't run anything");
    expect(p).toContain('Nick posts it himself');
  });

  it('says an internal note is staff only', () => {
    expect(revisePrompt({ ticket: 'NT-9', kind: 'internal-note' }, 't', 'i')).toContain('internal note');
  });
});

describe('reviseReply (check 11)', () => {
  it('trims the reply', () => {
    expect(reviseReply({ isError: false, text: '\n  New text.\n' })).toEqual({ ok: true, text: 'New text.' });
  });

  it('masks a key-like secret before the text is kept', () => {
    const r = reviseReply({ isError: false, text: 'See ghp_abcdefghijklmnopqrstuvwxyz0123456789 for it' });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
      expect(r.text).toContain('[hidden]');
    }
  });

  it('gives its own one-line reason for no result, an error result and a blank reply', () => {
    const none = reviseReply(null, 'No conversation found with session ID: x\n');
    expect(none).toEqual({ ok: false, reason: expect.stringContaining('without an answer') });
    expect(none.ok === false && none.reason).toContain('No conversation found');
    const err = reviseReply({ isError: true, text: 'it broke\nbadly' });
    expect(err).toEqual({ ok: false, reason: expect.stringContaining('it broke badly') });
    expect(reviseReply({ isError: false, text: '  \n ' })).toEqual({ ok: false, reason: 'claude sent back an empty reply' });
    for (const r of [none, err]) expect(r.ok === false && r.reason).not.toContain('\n');
  });

  it('refuses a runaway reply', () => {
    const r = reviseReply({ isError: false, text: 'word '.repeat(10_000) });
    expect(r.ok).toBe(false);
  });
});
