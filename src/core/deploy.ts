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

/** The command that answers the live commit, and where its checkout is, for the failed check's diagnosis and Realign. */
export interface DeployedShaCommand extends DeployCommand {
  /**
   * The host's checkout, an absolute path on the host (`/mnt/data/nuero`). Optional: with it, a deployedSha check that
   * fails can ask the host about the live commit and offer Realign. It needs `host`, and is only ever put inside quotes
   * in a command after `isHostPath` has passed it.
   */
  checkout?: string;
}

export interface DeployRecipe {
  /** The command whose output is the commit now live: the live machine is the truth, not the app's record. */
  deployedSha: DeployedShaCommand;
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
  if (d.checkout !== undefined) {
    if (typeof d.checkout !== 'string' || !isHostPath(d.checkout)) return "deployedSha's checkout should be an absolute path on the host, like /mnt/data/nuero (letters, digits and . _ - @ + only)";
    if (d.host === undefined) return "deployedSha's checkout needs a host";
    if (!isHostName(String(d.host))) return "deployedSha's host should be a plain ssh host name when it has a checkout";
  }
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

// ---- The failed deployedSha check: why the live commit isn't here, and Realign ----------------------------------------
//
// deployedSha says a commit the laptop's checkout doesn't have, even after a fetch. Three things can be true, and the
// card says which (`diagnoseLive`, pure; the runner reads the host and the trunk and passes what it read):
//   same-content: the host's commit has the same file tree and the same parent as a commit on the trunk: one change,
//                 committed twice under two ids. Realign moves the host's branch to the trunk's commit.
//   diverged:     the host has commits the trunk doesn't. Never reset: it is a real difference.
//   unknown:      it couldn't tell, and says why.

/** How many commits of the host's log are read, and of the trunk's. */
export const HOST_LOG_MAX = 30;
export const TRUNK_LOG_MAX = 200;

const isFullSha = (s: string): boolean => /^[0-9a-f]{40}$/.test(s);

/** An ssh host as `ssh <host>` and `git push <host>:<path>` take it: no space, no leading dash. */
export function isHostName(s: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/.test(s);
}

/**
 * An absolute path on the host that is safe inside single quotes in the host's shell and in a git push URL: letters,
 * digits and `. _ - @ +`, no `.` or `..` part.
 */
export function isHostPath(s: string): boolean {
  if (!/^\/[\w.@+-]+(\/[\w.@+-]+)*$/.test(s)) return false;
  return !s.split('/').some((p) => p === '.' || p === '..');
}

/** A branch name a command may carry: plain, with no `..`, no trailing `/`, no `.lock` ending. */
export function isBranchName(s: string): boolean {
  return /^[A-Za-z0-9_][\w./-]*$/.test(s) && !s.includes('..') && !s.includes('//') && !s.endsWith('/') && !s.endsWith('.lock');
}

/** A commit the host holds, as its log reads. */
export interface HostLogCommit {
  sha: string;
  tree: string;
  parents: string[];
  subject: string;
}

/** A commit on the trunk, as its log reads. */
export interface TrunkLogCommit {
  sha: string;
  tree: string;
  parents: string[];
}

/** What Realign does: one branch on one host's checkout moves from `live` to `match`, which has the same tree. */
export interface RealignPlan {
  host: string;
  checkout: string;
  branch: string;
  /** The commit the host's branch is at now. */
  live: string;
  /** The trunk's commit with the same tree and parent, which the branch moves to. */
  match: string;
  /** The file tree both commits have. */
  tree: string;
}

export type LiveDiagnosis =
  | {
      case: 'same-content';
      host: string;
      live: string;
      match: string;
      plan: RealignPlan;
      /** Why Realign isn't offered (uncommitted changes to tracked files, a detached HEAD, …), or null: it is. */
      refused: string | null;
    }
  | { case: 'diverged'; host: string; live: string; trunk: string; hostOnly: { sha: string; subject: string }[]; more: boolean }
  | { case: 'unknown'; host: string | null; live: string; why: string };

/** What a Realign did, kept on the job: what ran and what came of it. */
export interface RealignRecord {
  at: string;
  host: string;
  /** The commit the host's branch moved to (or would have). */
  to: string;
  /** The commands as they were shown on the card and run. */
  commands: string[];
  ok: boolean;
  /** The outcome in a line or a few: what was refused, or what the host said. */
  result: string;
}

/** Throws unless every part of the plan is the shape a command may carry. */
export function checkPlan(p: RealignPlan): void {
  if (!isHostName(p.host)) throw new Error(`won't realign "${p.host}": it isn't a plain ssh host name`);
  if (!isHostPath(p.checkout)) throw new Error(`won't realign ${p.checkout}: it isn't a plain absolute path`);
  if (!isBranchName(p.branch)) throw new Error(`won't move "${p.branch}": it isn't a plain branch name`);
  for (const [what, sha] of [['live', p.live], ['match', p.match], ['tree', p.tree]] as const) {
    if (!isFullSha(sha)) throw new Error(`won't realign: the ${what} commit isn't a 40-character sha`);
  }
}

/**
 * The ONE push Realign makes, from the laptop's checkout: the matching commit onto a ref of its own on the host, so the
 * host has the object. A new ref named for the commit: never a branch, never forced (no plus sign, no force flag), never a delete.
 */
export function realignPushArgs(p: RealignPlan): string[] {
  checkPlan(p);
  return ['push', `${p.host}:${p.checkout}`, `${p.match}:refs/ariadne/realign-${p.match.slice(0, 7)}`];
}

/**
 * The ONE command Realign runs on the host, through ssh: every check first, then a compare-and-swap of the one branch's
 * pointer (`update-ref` with the old value, so it moves only if the branch is still at `live`, and the old commit stays
 * in the reflog). The checks are the refusal: the branch is checked out and at `live`, both commits have the tree the
 * diagnosis read, and no tracked file has an uncommitted change (untracked files don't count). It changes no file.
 */
export function realignHostCommand(p: RealignPlan): string {
  checkPlan(p);
  return [
    `cd '${p.checkout}'`,
    `[ "$(git symbolic-ref --short -q HEAD)" = '${p.branch}' ]`,
    `[ "$(git rev-parse HEAD)" = '${p.live}' ]`,
    `[ "$(git rev-parse '${p.live}^{tree}')" = '${p.tree}' ]`,
    `[ "$(git rev-parse '${p.match}^{tree}')" = '${p.tree}' ]`,
    '[ -z "$(git status --porcelain --untracked-files=no)" ]',
    `git update-ref -m 'ariadne: realign to ${p.match.slice(0, 7)}' refs/heads/${p.branch} ${p.match} ${p.live}`,
  ].join(' && ');
}

/** What Realign runs, as the card shows it: the push from here, then the command on the host. */
export function realignLines(p: RealignPlan): string[] {
  return [`git ${realignPushArgs(p).join(' ')}`, `ssh ${p.host} ${realignHostCommand(p)}`];
}

/** The host's log as `git log --format=%H%x09%T%x09%P%x09%s` prints it, or null when a line isn't that. */
export function parseHostLog(text: string): HostLogCommit[] | null {
  const out: HostLogCommit[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const [sha = '', tree = '', parents = '', ...subject] = line.split('\t');
    const list = parents.split(' ').filter(Boolean);
    if (!isFullSha(sha) || !isFullSha(tree) || !list.every(isFullSha)) return null;
    out.push({ sha, tree, parents: list, subject: subject.join('\t') });
  }
  return out;
}

/** The trunk's log as `git log --format="%H %T %P"` prints it, or null when a line isn't that. */
export function parseTrunkLog(text: string): TrunkLogCommit[] | null {
  const out: TrunkLogCommit[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const [sha = '', tree = '', ...parents] = line.trim().split(/\s+/);
    if (!isFullSha(sha) || !isFullSha(tree) || !parents.every(isFullSha)) return null;
    out.push({ sha, tree, parents });
  }
  return out;
}

export interface HostState {
  /** The checked-out branch, or '' for a detached HEAD. */
  branch: string;
  head: string;
  /** Tracked files with uncommitted changes (untracked files are not listed). */
  dirty: string[];
}

/** The host's `branch=…`, `head=…` lines, then `git status --porcelain --untracked-files=no`, or null. */
export function parseHostState(text: string): HostState | null {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const branch = /^branch=(.*)$/.exec(lines[0] ?? '');
  const head = /^head=([0-9a-f]{40})$/.exec(lines[1] ?? '');
  if (!branch || !head) return null;
  return { branch: (branch[1] as string).trim(), head: head[1] as string, dirty: lines.slice(2).map((l) => l.slice(3).trim() || l.trim()) };
}

export interface DiagnoseInput {
  host: string;
  checkout: string;
  /** The trunk's name, for the words. */
  trunk: string;
  live: string;
  hostLog: HostLogCommit[];
  state: HostState;
  trunkLog: TrunkLogCommit[];
  /** Which of the host's commits this checkout already has. */
  localHas: ReadonlySet<string>;
}

const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** A host's commit message in a line, safe to show: control characters gone, cut. */
const subjectOf = (s: string): string => s.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);

/** Which of the three cases the failed check is, from what was read. Pure and read-only by construction. */
export function diagnoseLive(i: DiagnoseInput): LiveDiagnosis {
  const unknown = (why: string): LiveDiagnosis => ({ case: 'unknown', host: i.host, live: i.live, why });
  const tip = i.hostLog[0];
  if (tip === undefined || tip.sha !== i.live) return unknown(`${i.host}'s log doesn't start at the live commit ${i.live.slice(0, 7)}`);
  const match = i.trunkLog.find((c) => c.tree === tip.tree && sameList(c.parents, tip.parents));
  if (match !== undefined) {
    const plan: RealignPlan = { host: i.host, checkout: i.checkout, branch: i.state.branch, live: i.live, match: match.sha, tree: tip.tree };
    let refused: string | null = null;
    if (i.state.head !== i.live) refused = `${i.host}'s checkout is at ${i.state.head.slice(0, 7)}, not the live commit`;
    else if (i.state.branch === '') refused = `${i.host}'s checkout has a detached HEAD, so there is no branch to move`;
    else if (!isBranchName(i.state.branch)) refused = `${i.host}'s branch name isn't one ARIADNE will put in a command`;
    else if (i.state.dirty.length > 0) {
      const shown = i.state.dirty.slice(0, 5).join(', ');
      refused = `${i.host}'s checkout has uncommitted changes to tracked files (${shown}${i.state.dirty.length > 5 ? ` and ${i.state.dirty.length - 5} more` : ''}): commit or undo them there first`;
    }
    return { case: 'same-content', host: i.host, live: i.live, match: match.sha, plan, refused };
  }
  const hostOnly: { sha: string; subject: string }[] = [];
  let reachedKnown = false;
  for (const c of i.hostLog) {
    if (i.localHas.has(c.sha)) {
      reachedKnown = true;
      break;
    }
    hostOnly.push({ sha: c.sha, subject: subjectOf(c.subject) });
  }
  if (hostOnly.length === 0) return unknown(`every recent commit on ${i.host} is here already, yet the live commit isn't`);
  return { case: 'diverged', host: i.host, live: i.live, trunk: i.trunk, hostOnly, more: !reachedKnown && i.hostLog.length >= HOST_LOG_MAX };
}

/**
 * The failed check's line, in plain words (one line: the job's error and the card's headline). `where` is the laptop's
 * checkout. It says what Realign would do, or why it won't, and for a divergence that nothing is reset.
 */
export function diagnosisLine(d: LiveDiagnosis, where: string): string {
  const head = `the live commit ${d.live.slice(0, 7)} isn't in ${where}`;
  switch (d.case) {
    case 'same-content': {
      const match = d.match.slice(0, 7);
      const said = `${d.host} holds the same files and parent as ${match} here: the same change committed twice, under two commit ids.`;
      return d.refused === null ? `${head}: ${said} Realign ${d.host} to ${match} puts it right.` : `${head}: ${said} Realign is refused: ${d.refused}.`;
    }
    case 'diverged': {
      const n = d.hostOnly.length;
      const names = d.hostOnly.slice(0, 3).map((c) => `${c.sha.slice(0, 7)} ${c.subject}`.trim());
      const rest = n > 3 ? `, and ${n - 3}${d.more ? ' or more' : ''} more` : d.more ? ', and more' : '';
      return `${head}: ${d.host} has ${n}${d.more ? ' or more' : ''} commit${n === 1 && !d.more ? '' : 's'} that ${d.trunk} doesn't (${names.join('; ')}${rest}). ARIADNE never resets a host: bring them into ${d.trunk} by a PR or by hand, then Deploy now.`;
    }
    case 'unknown':
      return `${head}, and ARIADNE couldn't tell why: ${d.why}.`;
  }
}
