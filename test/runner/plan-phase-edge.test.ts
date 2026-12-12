import { describe, expect, it } from 'vitest';
import { absoluteRulePath, stepPermissions } from '../../src/runner/permissions.js';

describe("a planning job whose brief's folder holds the job's own folder", () => {
  it("doesn't deny the step writing its own plan.md", () => {
    // The brief is in Nick's home folder; the app's data folder (and so the job's folder) is under it too.
    const jobWorktree = 'C:/Users/N/AppData/Local/work-loop/work/plan/job-1';
    const p = stepPermissions('plan-phase', {
      jobWorktree,
      commands: {},
      protectedTrunks: null,
      request: 'Plan a phase of ARIADNE from C:/Users/N/brief.md',
      searchRepos: ['C:/r/ariadne', 'C:/Users/N'],
    });
    const own = `${absoluteRulePath(jobWorktree)}/.work-loop/plan.md`;
    const covering = p.deny.filter((r) => {
      const m = /^Edit\((.*)\/\*\*\)$/.exec(r);
      return m !== null && own.toLowerCase().startsWith(`${m[1]!.toLowerCase()}/`);
    });
    expect(covering).toEqual([]);
  });
});
