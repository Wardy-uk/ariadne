import { describe, expect, it } from 'vitest';
import type { ExecResult } from '../../src/runner/exec.js';
import { assess, parseVerdict, verdictArgs, verdictPrompt } from '../../src/runner/verdict.js';

describe('the safety check on a command', () => {
  it('reads the verdict, whether it stays in the folder, and the plain question for the card', () => {
    expect(
      parseVerdict(
        'VERDICT: SAFE_LOCAL\nWHY: It only clears the build folder in the job copy.\nQUESTION: Let this job clear its build folder?\nYES: The old build output is deleted and rebuilt.',
      ),
    ).toEqual({
      call: 'allow',
      local: true,
      why: 'It only clears the build folder in the job copy.',
      question: 'Let this job clear its build folder?',
      yes: 'The old build output is deleted and rebuilt.',
    });
    expect(parseVerdict('VERDICT: SAFE\nWHY: Reads a public page.\nQUESTION: Let this job read a web page?\nYES: It reads it.')).toMatchObject({
      call: 'allow',
      local: false,
    });
    expect(parseVerdict('  VERDICT: DENY\nWHY: git checkout would throw away the uncommitted dedupe fix.\n')).toEqual({
      call: 'deny',
      local: false,
      why: 'git checkout would throw away the uncommitted dedupe fix.',
    });
    expect(parseVerdict('VERDICT: ASK\nWHY: Depends on whether the old export is still used.')).toMatchObject({ call: 'ask', local: false });
    expect(parseVerdict('I think this is fine')).toEqual({ call: 'none', local: false, why: 'The safety check gave no clear answer.' });
    expect(parseVerdict('VERDICT: SAFE_LOCAL')).toEqual({ call: 'none', local: false, why: 'The safety check gave no clear answer.' });
  });

  it("gives the check the step's folder, what it wants, its own words, its recent actions and the uncommitted changes, kept short", () => {
    const prompt = verdictPrompt({
      step: 'build',
      folder: 'C:/w/job-1',
      request: `Add a floor-plan view. ${'x'.repeat(2000)}`,
      summary: 'Bash: git checkout -- vesta/vite.config.js',
      description: 'Revert my vite.config.js change for VESTA',
      recent: ['Edit: vesta/vite.config.js', 'Bash: cp vesta/vite.config.js C:/tmp/b.js'],
      changes: `+  resolve: { dedupe: ['react', 'react-dom'] },\n${'y'.repeat(20_000)}`,
    });
    expect(prompt).toContain('Step: build');
    expect(prompt).toContain("The step's folder: C:/w/job-1");
    expect(prompt).toContain('Bash: git checkout -- vesta/vite.config.js');
    expect(prompt).toContain('Revert my vite.config.js change for VESTA');
    expect(prompt).toContain('Bash: cp vesta/vite.config.js C:/tmp/b.js');
    expect(prompt).toContain("resolve: { dedupe: ['react', 'react-dom'] }");
    // Windows limits a command line to 32k characters, and the prompt is an argument.
    expect(prompt.length).toBeLessThan(12_000);
  });

  it('runs claude on the login with no tools, no MCP, no settings and no saved session', () => {
    const args = verdictArgs('the prompt');
    expect(args.slice(0, 2)).toEqual(['-p', 'the prompt']);
    for (const [flag, value] of [['--tools', ''], ['--setting-sources', ''], ['--model', 'sonnet'], ['--output-format', 'json']]) {
      expect(args[args.indexOf(flag as string) + 1]).toBe(value);
    }
    expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands', '--system-prompt']));
    expect(args).not.toContain('--bare');
  });
});

describe('what a safety check costs (17 Dec 2026)', () => {
  const input = { step: 'build', folder: 'C:/w/job-1', request: 'r', summary: 'Bash: git push', recent: [], changes: '' };
  const cmd = { file: 'claude', args: [] as string[] };
  const result = (over: Record<string, unknown>): ExecResult => ({ code: 0, stdout: JSON.stringify({ type: 'result', is_error: false, result: 'VERDICT: SAFE_LOCAL\nWHY: local.', ...over }), stderr: '' });

  it("returns the check's own tokens and cost beside its verdict", async () => {
    const out = await assess(async () => result({ total_cost_usd: 0.004, usage: { input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 7, cache_read_input_tokens: 9 } }), cmd, {}, 'C:/w', input);
    expect(out.verdict).toMatchObject({ call: 'allow', local: true });
    expect(out.costUsd).toBe(0.004);
    expect(out.usage).toEqual({ input: 100, output: 20, cacheCreation: 7, cacheRead: 9 });
  });

  it('gives null, never 0, when the result carries no figures', async () => {
    const out = await assess(async () => result({}), cmd, {}, 'C:/w', input);
    expect(out.verdict).toMatchObject({ call: 'allow' });
    expect(out.costUsd).toBeNull();
    expect(out.usage).toBeNull();
    expect(out.modelUsage).toBeNull();
  });

  it('answers none with no figures, and never throws, when the call fails, is not JSON or throws', async () => {
    const failed = await assess(async () => ({ code: 1, stdout: '', stderr: 'boom' }), cmd, {}, 'C:/w', input);
    expect(failed).toMatchObject({ verdict: { call: 'none' }, usage: null, costUsd: null, modelUsage: null });
    const notJson = await assess(async () => ({ code: 0, stdout: 'not json', stderr: '' }), cmd, {}, 'C:/w', input);
    expect(notJson).toMatchObject({ verdict: { call: 'none' }, usage: null, costUsd: null });
    const threw = await assess(async () => { throw new Error('no claude'); }, cmd, {}, 'C:/w', input);
    expect(threw).toMatchObject({ verdict: { call: 'none' }, usage: null, costUsd: null });
  });
});
