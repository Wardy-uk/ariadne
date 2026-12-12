import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addPhase } from '../../src/runner/projects.js';

describe("adding a phase while the project's file doesn't parse", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'work-loop-plan-edge-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses, rather than making a second file for the same project', () => {
    mkdirSync(join(dir, 'projects'), { recursive: true });
    // Nick's ARIADNE project, mid-edit: a trailing comma, so it isn't JSON for now.
    writeFileSync(
      join(dir, 'projects', 'ariadne-build.json'),
      '{ "name": "ARIADNE", "goal": "Build itself", "phases": [ { "name": "One", "jobs": [ { "id": "A", "request": "Do A", "repo": "r1", "doneWhen": "A" } ] } ], }',
    );
    const plan = `\`\`\`json\n${JSON.stringify({ goal: 'Build itself', phase: { name: 'Two', jobs: [{ id: 'A', request: 'Do A again', repo: 'r1', dependsOn: [], doneWhen: 'A' }] } })}\n\`\`\`\n`;
    let error: string | null = null;
    try {
      addPhase(dir, 'ARIADNE', plan, [{ name: 'r1', path: 'C:/r/r1' }]);
    } catch (err) {
      error = (err as Error).message;
    }
    expect(readdirSync(join(dir, 'projects')).sort()).toEqual(['ariadne-build.json']);
    expect(error).not.toBeNull();
  });
});
