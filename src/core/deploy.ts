// Deploy recipes, pure: the shape of a repo's `deploy` in repos.json, its check, the placeholders, the `when` rule
// and the redaction every printed or logged line goes through. The running is src/runner/deploy.ts.

/** A command run on this laptop in the repo's folder, or on a host through ssh. */
export interface DeployCommand {
  host?: string;
  command: string;
}

interface StepBase {
  name: string;
  /**
   * Path prefixes (repo-relative, `/` separators). The step runs only if a file changed between the live commit and
   * `<sha>` matches one and no `!` entry. An entry with `*` (any characters, `/` included) must match the whole path;
   * one without is a prefix.
   */
  when?: string[];
}

export type DeployStep = StepBase &
  (
    | { type: 'ff-trunk' }
    | { type: 'run'; command: string; expect?: string }
    | { type: 'ssh'; host: string; command: string; expect?: string }
    | { type: 'netlify'; folder: string; site: string; check: string }
    | { type: 'check-url'; url: string; contains?: string; withinSeconds?: number }
    /**
     * ARIADNE's own: once no step is running, the app quits and starts again from the repo's checkout. Only as the
     * last step, and only in a merged job's deploy in the app (not `ctl deploy`, not the dev host).
     */
    | { type: 'restart-self' }
  );

export interface DeployRecipe {
  /** The command whose output is the commit now live: the live machine is the truth, not the app's record. */
  deployedSha: DeployCommand;
  steps: DeployStep[];
}

export const STEP_TYPES = ['ff-trunk', 'run', 'ssh', 'netlify', 'check-url', 'restart-self'] as const;

/** check-url's limit when a step sets none. */
export const DEFAULT_WITHIN_SECONDS = 300;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** What's wrong with a recipe, in plain words, or null. Anything wrong refuses the whole deploy before it runs. */
export function checkRecipe(x: unknown): string | null {
  if (!isObject(x)) return 'deploy should be an object with deployedSha and steps';
  const d = x.deployedSha;
  if (!isObject(d) || !isText(d.command)) return 'deployedSha needs a command';
  if (d.host !== undefined && !isText(d.host)) return "deployedSha's host should be text";
  if (!Array.isArray(x.steps) || x.steps.length === 0) return 'steps should be a list with at least one step';
  const names = new Set<string>();
  for (const [i, s] of x.steps.entries()) {
    const at = `step ${i + 1}`;
    if (!isObject(s)) return `${at} should be an object`;
    if (!isText(s.name)) return `${at} needs a name`;
    if (names.has(s.name)) return `two steps are called ${s.name}`;
    names.add(s.name);
    const named = `step ${s.name}`;
    if (!(STEP_TYPES as readonly unknown[]).includes(s.type)) return `${named} has an unknown type (${String(s.type)}): use one of ${STEP_TYPES.join(', ')}`;
    if (s.when !== undefined && (!Array.isArray(s.when) || s.when.length === 0 || !s.when.every(isText))) {
      return `${named}: when should be a list of path prefixes`;
    }
    if (s.when !== undefined && !(s.when as string[]).some((w) => !w.startsWith('!'))) return `${named}: when needs a path that isn't an exclude`;
    if (s.type === 'restart-self' && i !== x.steps.length - 1) return `${named} is restart-self: it must be the last step, as the app quits there`;
    const need = (...fields: string[]): string | null => {
      const missing = fields.find((f) => !isText(s[f]));
      return missing ? `${named} (${String(s.type)}) needs ${missing}` : null;
    };
    const optionalText = (f: string): string | null => (s[f] !== undefined && typeof s[f] !== 'string' ? `${named}: ${f} should be text` : null);
    const problem =
      s.type === 'run'
        ? (need('command') ?? optionalText('expect'))
        : s.type === 'ssh'
          ? (need('host', 'command') ?? optionalText('expect'))
          : s.type === 'netlify'
            ? need('folder', 'site', 'check')
            : s.type === 'check-url'
              ? (need('url') ??
                optionalText('contains') ??
                (s.withinSeconds !== undefined && !(typeof s.withinSeconds === 'number' && s.withinSeconds > 0)
                  ? `${named}: withinSeconds should be a number above 0`
                  : null))
              : null;
    if (problem) return problem;
  }
  return null;
}

export interface Placeholders {
  sha: string;
  /** The sha's first 7 characters, as a site's version file may hold it. */
  sha7: string;
  /** The commit live before this deploy (deployedSha's answer). */
  from: string;
}

/** Fills `<sha>`, `<sha7>` and `<from>` into a command or text. */
export function fill(text: string, p: Placeholders): string {
  return text.split('<sha7>').join(p.sha7).split('<sha>').join(p.sha).split('<from>').join(p.from);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

/** Whether one `when` entry (without its `!`) matches a changed file's path. */
export function pathMatches(pattern: string, file: string): boolean {
  if (!pattern.includes('*')) return file.startsWith(pattern);
  const re = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`);
  return re.test(file);
}

/**
 * Whether a step's `when` lets it run for the files changed: a file counts if it matches an include and no exclude.
 * `why` is for the step's line: the file that counts, or what didn't change.
 */
export function matchesWhen(when: string[] | undefined, files: string[]): { run: boolean; why: string } {
  if (!when) return { run: true, why: 'always runs' };
  const includes = when.filter((w) => !w.startsWith('!'));
  const excludes = when.filter((w) => w.startsWith('!')).map((w) => w.slice(1));
  const counted = files.filter((f) => includes.some((p) => pathMatches(p, f)) && !excludes.some((p) => pathMatches(p, f)));
  if (counted.length > 0) {
    const more = counted.length > 1 ? ` and ${counted.length - 1} more` : '';
    return { run: true, why: `${counted[0]}${more} changed` };
  }
  if (files.length === 0) return { run: false, why: 'no files changed' };
  const leftOut = excludes.length > 0 ? ` (not counting ${excludes.join(', ')})` : '';
  return { run: false, why: `nothing under ${includes.join(', ')} changed${leftOut}` };
}

/** Text with every secret in it replaced. Every printed and logged line goes through this. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join('[hidden]');
  return out;
}

/** A sha as typed for `deploy`: 7 to 40 hex characters. */
export function isShaLike(s: string): boolean {
  return /^[0-9a-f]{7,40}$/i.test(s);
}
