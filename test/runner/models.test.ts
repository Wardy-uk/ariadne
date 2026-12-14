// Options' models.json, Save's check with claude, and the model and effort on every step's command line.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MODEL_DEFAULTS } from '../../src/core/models.js';
import { type ModelCheck, checkModel, modelCheckArgs, readModelCheck, stepArgs } from '../../src/runner/claude.js';
import { changedModels, modelSettingsFile, modelsPath, readModelSettings, saveModelSettings, writeModelSettings } from '../../src/runner/models.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'models-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const base = { sessionId: 'S', settingsFile: 'f.json', strictMcp: true, pluginDir: 'M' };
const flag = (args: string[], name: string): string | undefined => args[args.indexOf(name) + 1];

describe('the command line (check 2)', () => {
  it('carries --model and --effort on a new session and on a resumed one', () => {
    for (const resume of [false, true]) {
      const args = stepArgs({ ...base, resume, model: 'sonnet', effort: 'medium' });
      expect(flag(args, '--model')).toBe('sonnet');
      expect(flag(args, '--effort')).toBe('medium');
    }
    expect(flag(stepArgs({ ...base, resume: true, model: 'opus', effort: 'high' }), '--model')).toBe('opus');
  });
});

describe("Save's check with claude", () => {
  it('runs one tiny run: no tools, settings, MCP or session, low effort, a 5-cent cap', () => {
    const args = modelCheckArgs('sonet');
    expect(flag(args, '--model')).toBe('sonet');
    expect(flag(args, '--effort')).toBe('low');
    expect(flag(args, '--max-budget-usd')).toBe('0.05');
    expect(flag(args, '--tools')).toBe('');
    expect(flag(args, '--setting-sources')).toBe('');
    for (const f of ['--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands']) expect(args).toContain(f);
  });

  // As claude 2.1.341 answered `--model sonet` on 13 Dec 2026 (trimmed).
  const REFUSED = {
    code: 1,
    stderr: '[claude-code:unrecognized_model] {"model":"sonet","query_source":"sdk"}\n',
    stdout: JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error_status: 404,
      result: "There's an issue with the selected model (sonet). It may not exist or you may not have access to it.",
    }),
  };

  it('reads a model claude refuses as refused, with its words', () => {
    expect(readModelCheck(REFUSED)).toEqual({
      ok: false,
      refused: true,
      why: "There's an issue with the selected model (sonet). It may not exist or you may not have access to it.",
    });
    // The stderr marker alone is enough.
    expect(readModelCheck({ code: 1, stdout: '', stderr: '[claude-code:unrecognized_model] {}' })).toMatchObject({ refused: true });
  });

  it('reads a run that answered, or stopped on its budget, as accepted', () => {
    expect(readModelCheck({ code: 0, stderr: '', stdout: JSON.stringify({ is_error: false, subtype: 'success', result: 'OK' }) })).toEqual({ ok: true });
    expect(readModelCheck({ code: 1, stderr: '', stdout: JSON.stringify({ is_error: true, subtype: 'error_max_budget_usd' }) })).toEqual({ ok: true });
  });

  it("reads any other failure as couldn't tell, not as refused", () => {
    expect(readModelCheck({ code: 1, stderr: 'Not logged in', stdout: '' })).toEqual({ ok: false, refused: false, why: 'Not logged in' });
  });

  it('asks the claude the app runs, and never throws', async () => {
    const exec = vi.fn(async () => REFUSED);
    const r = await checkModel(exec, { file: 'claude.exe', args: [] }, {}, 'sonet');
    expect(r).toMatchObject({ ok: false, refused: true });
    expect(exec).toHaveBeenCalledWith('claude.exe', modelCheckArgs('sonet'), { env: {} });
    expect(await checkModel(async () => Promise.reject(new Error('spawn ENOENT')), { file: 'x', args: [] }, {}, 'opus')).toEqual({ ok: false, refused: false, why: 'spawn ENOENT' });
  });
});

describe('models.json', () => {
  it('reads the defaults with no file, and refuses a bad one with why, never throwing', () => {
    expect(readModelSettings(dir)).toEqual(MODEL_DEFAULTS);
    writeFileSync(modelsPath(dir), '{ not json');
    expect(readModelSettings(dir)).toMatchObject({ error: expect.stringContaining("doesn't read") });
    writeFileSync(modelsPath(dir), JSON.stringify({ build: { model: 'sonnet', effort: 'turbo' } }));
    expect(readModelSettings(dir)).toMatchObject({ error: expect.stringContaining('effort') });
    // The runner's port says so, which stops the step with the why.
    expect(() => modelSettingsFile(dir)()).toThrow('fix it in Options');
  });

  it('writes every row and reads them back', () => {
    writeModelSettings(dir, { ...MODEL_DEFAULTS, review: { model: 'sonnet', effort: 'low' } });
    expect(readModelSettings(dir)).toEqual({ ...MODEL_DEFAULTS, review: { model: 'sonnet', effort: 'low' } });
  });

  it('lists each changed model once', () => {
    const edited = { ...MODEL_DEFAULTS, review: { model: 'sonet', effort: 'high' as const }, plan: { model: 'sonet', effort: 'high' as const } };
    expect(changedModels(MODEL_DEFAULTS, edited)).toEqual(['sonet']);
    expect(changedModels(MODEL_DEFAULTS, { ...MODEL_DEFAULTS, build: { model: 'sonnet', effort: 'max' } })).toEqual([]);
  });
});

describe('Save (check 7)', () => {
  const refuse = (bad: string) => async (model: string): Promise<ModelCheck> =>
    model === bad ? { ok: false, refused: true, why: `There's an issue with the selected model (${bad}).` } : { ok: true };

  it('with a model claude refuses saves nothing, and says which model and step', async () => {
    const check = vi.fn(refuse('sonet'));
    const r = await saveModelSettings(dir, { review: { model: 'sonet', effort: 'high' } }, check, new Set());
    expect(r).toMatchObject({ ok: false, model: 'sonet' });
    expect(r.ok === false && r.error).toContain('claude doesn\'t accept the model `sonet` (review): nothing was saved');
    expect(existsSync(modelsPath(dir))).toBe(false);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("with a model it couldn't check saves nothing either", async () => {
    const r = await saveModelSettings(dir, { build: { model: 'fable', effort: 'high' } }, async () => ({ ok: false, refused: false, why: 'Not logged in' }), new Set());
    expect(r.ok === false && r.error).toContain("couldn't check the model `fable` (build)");
    expect(existsSync(modelsPath(dir))).toBe(false);
  });

  it('with every model accepted saves, and asks only about models that changed, each once a run', async () => {
    const check = vi.fn(async (_model: string): Promise<ModelCheck> => ({ ok: true }));
    const accepted = new Set<string>();
    const r = await saveModelSettings(dir, { review: { model: 'sonnet', effort: 'low' }, fix: { model: 'claude-sonnet-5-5', effort: 'high' } }, check, accepted);
    expect(r.ok).toBe(true);
    // sonnet is a default already in use elsewhere, but review's changed to it: asked once; so is the full name.
    expect(check.mock.calls.map((c) => c[0])).toEqual(['sonnet', 'claude-sonnet-5-5']);
    expect(readModelSettings(dir)).toMatchObject({ review: { model: 'sonnet', effort: 'low' }, fix: { model: 'claude-sonnet-5-5' } });
    // Saved again with only an effort changed: claude isn't asked.
    await saveModelSettings(dir, { review: { model: 'sonnet', effort: 'medium' }, fix: { model: 'claude-sonnet-5-5', effort: 'high' } }, check, accepted);
    expect(check).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(modelsPath(dir), 'utf8')).review).toEqual({ model: 'sonnet', effort: 'medium' });
  });

  it('refuses a malformed edit before asking claude', async () => {
    const check = vi.fn(async (): Promise<ModelCheck> => ({ ok: true }));
    const r = await saveModelSettings(dir, { build: { model: 'sonnet', effort: 'turbo' } }, check, new Set());
    expect(r.ok).toBe(false);
    expect(check).not.toHaveBeenCalled();
  });
});
