// What each repo of a multi-repo job did about its tests (D41, MR5), pure. A repo with no `test` command shows "not run" for
// that repo only: never for the job. The app reads each repo's commands when a build or fix ends (`gatherCheck`, per repo) and
// records them as `RepoTests`; the result of a run is the reviewer's `Tests: <repo>: <command> <result>` line.

/** One repo's test command as repos.json has it when a build or fix ended; null is none. */
export interface RepoTests {
  repo: string;
  command: string | null;
}

/** "not run" and why, in one repo's line. */
export const NOT_RUN = 'not run';

/** Each `Tests: <repo>: <command> <result>` line of findings.md, by repo name (case ignored); the last line for a repo wins. */
export function parseRepoTests(findings: string, repos: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of findings.matchAll(/^[\s*_>-]*tests[\s*_]*:[\s*_]*(.+?)\s*$/gim)) {
    const text = m[1] ?? '';
    for (const repo of repos) {
      const head = `${repo.toLowerCase()}:`;
      if (text.toLowerCase().startsWith(head)) {
        const rest = text.slice(head.length).trim();
        if (rest !== '') out.set(repo, rest);
      }
    }
  }
  return out;
}

/**
 * One line per repo: its recorded run, or "not run". A repo with no test command says so; one with a command and no recorded
 * run says the review recorded none. The other repos' lines are untouched either way.
 */
export function repoTestLines(repos: readonly RepoTests[], findings: string | null): string[] {
  const recorded = findings === null ? new Map<string, string>() : parseRepoTests(findings, repos.map((r) => r.repo));
  return repos.map((r) => {
    if (r.command === null || r.command.trim() === '') return `${r.repo}: ${NOT_RUN} (no test command)`;
    return `${r.repo}: ${recorded.get(r.repo) ?? `${NOT_RUN} (the review recorded no test run)`}`;
  });
}

/** What the size card says of each repo's tests when the work is there but not yet reviewed: the command, or "not run". */
export function repoTestsCardLines(repos: readonly RepoTests[]): string[] {
  return repos.map((r) => (r.command === null || r.command.trim() === '' ? `${r.repo}: tests ${NOT_RUN} (no test command)` : `${r.repo}: tests run with ${r.command.trim()}`));
}
