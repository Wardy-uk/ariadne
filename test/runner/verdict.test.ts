import { describe, expect, it } from 'vitest';
import { parseVerdict, verdictArgs, verdictPrompt } from '../../src/runner/verdict.js';

describe('the safety check on an approval card', () => {
  it('reads the advice line, and gives no advice when the answer is anything else', () => {
    expect(parseVerdict('DENY: git checkout would throw away the uncommitted dedupe fix.')).toEqual({
      call: 'deny',
      why: 'git checkout would throw away the uncommitted dedupe fix.',
    });
    expect(parseVerdict('  ALLOW: deletes one backup file the step made itself.\n')).toEqual({
      call: 'allow',
      why: 'deletes one backup file the step made itself.',
    });
    expect(parseVerdict('ASK: depends on whether the old export is still used.')).toEqual({
      call: 'ask',
      why: 'depends on whether the old export is still used.',
    });
    expect(parseVerdict('I think this is fine')).toEqual({ call: 'none', why: 'The safety check gave no clear answer.' });
    expect(parseVerdict('')).toEqual({ call: 'none', why: 'The safety check gave no clear answer.' });
  });

  it('gives the check what the step wants, its own words, its recent actions and the uncommitted changes, kept short', () => {
    const prompt = verdictPrompt({
      step: 'build',
      request: `Add a floor-plan view. ${'x'.repeat(2000)}`,
      summary: 'Bash: git checkout -- vesta/vite.config.js',
      description: 'Revert my vite.config.js change for VESTA',
      recent: ['Edit: vesta/vite.config.js', 'Bash: cp vesta/vite.config.js C:/tmp/b.js'],
      changes: `+  resolve: { dedupe: ['react', 'react-dom'] },\n${'y'.repeat(20_000)}`,
    });
    expect(prompt).toContain('Step: build');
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
