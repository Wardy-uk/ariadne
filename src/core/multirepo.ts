// Multi-repo jobs, the data model (D41, part MR1; docs/multi-repo.md). Pure: no I/O, no clock.
//
// A job has a primary repo (the fields it has always had: `repoPath`, `baseBranch`, `prUrl`, `deploy`, ...) and up to two
// extras, kept in `Job.extras`. Nothing creates an extra yet (MR2 onwards do): this part is the shape, the store and the
// reads, with no behaviour change. A job with no extras, or one saved before them, reads exactly as it did.

import type { Deploy, Job, PrDraft, PrMerge, PrState } from './job.js';

/** A job's repos in all: the primary and at most two extras (docs/multi-repo.md, "What a multi-repo job is"). */
export const MAX_REPOS = 3;

/**
 * What the job knows of one repo's pull request. For the primary it is the job's own fields (`prUrl`, `prMerge`,
 * `prOpenedAt`, `prDraft`, `deploy`, `mergeWhenReady`, `merging`, `mergeError`), which stay where they are; an extra keeps
 * its own here.
 */
export interface RepoPr {
  url: string | null;
  /** Open, draft, closed or merged, as the last merge read found it. Null before a read. */
  state: PrState | null;
  /** Whether it can merge, by the last read (the primary's `Job.prMerge`). */
  merge: PrMerge | null;
  /** The merge commit once merged (the primary's `Job.deploy.sha`), or null. */
  sha: string | null;
  openedAt: string | null;
  /** The title and description where the app couldn't make the PR itself (the primary's `Job.prDraft`). */
  prDraft: PrDraft | null;
  /** This repo's deploy after its own merge (the primary's `Job.deploy`). */
  deploy: Deploy | null;
  mergeWhenReady: { at: string } | null;
  merging: { at: string } | null;
  mergeError: string | null;
}

/** A repo with nothing yet: no PR, no read, no deploy. */
export function emptyRepoPr(): RepoPr {
  return {
    url: null,
    state: null,
    merge: null,
    sha: null,
    openedAt: null,
    prDraft: null,
    deploy: null,
    mergeWhenReady: null,
    merging: null,
    mergeError: null,
  };
}

/** An extra repo of a job: where it is, the trunk it starts from, where its PR goes, and what must merge before it. */
export interface ExtraRepo {
  /** The name Nick uses for it (repos.json `name`, else its folder's): also its subfolder in the job folder. */
  name: string;
  repoPath: string;
  /** This repo's own trunk: its fresh fetch and its PR's target. */
  baseBranch: string;
  /** The git remote its PR goes to (repos.json `prRemote`; `origin` unless set). */
  prRemote: string;
  /** The name of the repo that merges before this one, or null: the owner's order, fixed at plan approval. */
  after: string | null;
  /** Its PR's state. Missing until it has one: read through `reposOf`. */
  pr?: RepoPr | null;
}

/** The job's extra repos: none for a single-repo job, and for a job saved before they existed. */
export function extrasOf(job: Job): ExtraRepo[] {
  return Array.isArray(job.extras) ? job.extras : [];
}

/** One repo of a job, primary first, with its PR state whichever way it is kept. */
export interface JobRepo {
  name: string;
  primary: boolean;
  repoPath: string;
  baseBranch: string;
  /** An extra's PR remote; null for the primary, whose remote is the repo's own setting (`prRemote` in repos.json). */
  prRemote: string | null;
  after: string | null;
  pr: RepoPr;
}

/** The primary's PR state, from the job's own fields: what an extra keeps in `ExtraRepo.pr`. */
export function primaryPrOf(job: Job): RepoPr {
  return {
    url: job.prUrl,
    state: job.prMerge?.pr ?? null,
    merge: job.prMerge,
    sha: job.deploy?.sha ?? null,
    openedAt: job.prOpenedAt,
    prDraft: job.prDraft ?? null,
    deploy: job.deploy ?? null,
    mergeWhenReady: job.mergeWhenReady ?? null,
    merging: job.merging ?? null,
    mergeError: job.mergeError ?? null,
  };
}

/**
 * Every repo of the job in order, the primary first and then the extras as stored. `primaryName` is the name Nick uses
 * for the job's own repo (the runner reads it from repos.json: the job stores a path). A single-repo job gives exactly
 * one repo, whose PR state is the job's own fields.
 */
export function reposOf(job: Job, primaryName: string): JobRepo[] {
  return [
    { name: primaryName, primary: true, repoPath: job.repoPath, baseBranch: job.baseBranch, prRemote: null, after: null, pr: primaryPrOf(job) },
    ...extrasOf(job).map((e) => ({
      name: e.name,
      primary: false,
      repoPath: e.repoPath,
      baseBranch: e.baseBranch,
      prRemote: e.prRemote,
      after: e.after,
      pr: e.pr ?? emptyRepoPr(),
    })),
  ];
}

/** The extra repo a name stands for (ignoring case), or null: the primary has no name here, it is `repo` null. */
export function extraNamed(job: Job, name: string): ExtraRepo | null {
  return extrasOf(job).find((x) => x.name.toLowerCase() === name.toLowerCase()) ?? null;
}

/** One repo's PR state: the primary's from the job's own fields (`repo` null), an extra's from its own slot. */
export function prOf(job: Job, repo: string | null): RepoPr {
  if (repo === null) return primaryPrOf(job);
  return extraNamed(job, repo)?.pr ?? emptyRepoPr();
}

/**
 * The job with one extra's PR state changed: only that extra's slot, never the primary's fields (`prUrl`, `prMerge`, ... stay the
 * job's own), so a single-repo job is returned as it was. A name the job doesn't have changes nothing.
 */
export function withExtraPr(job: Job, repo: string, patch: Partial<RepoPr>): Job {
  const extras = extrasOf(job);
  const at = extras.findIndex((x) => x.name.toLowerCase() === repo.toLowerCase());
  if (at < 0) return job;
  const x = extras[at] as ExtraRepo;
  return { ...job, extras: extras.map((e, i) => (i === at ? { ...x, pr: { ...(x.pr ?? emptyRepoPr()), ...patch } } : e)) };
}

/** One repo's PR that conflicts with its trunk; the primary is named by the caller (the job stores a path), an extra by its name. */
export interface RepoConflict {
  /** The repo's name: an extra's, or `primaryName` for the primary. */
  repo: string;
  /** Null for the primary, as an event carries it. */
  extra: string | null;
  trunk: string;
  files: string[];
}

/**
 * Every repo of a job across repos whose open PR conflicts with its own trunk, by that repo's last read, in order (the primary first).
 * Null for a single-repo job, so it says nothing there: `conflictOf` is its own. A repo away from its PR, or with none, never conflicts.
 */
export function repoConflictsOf(job: Job, primaryName: string): RepoConflict[] | null {
  const extras = extrasOf(job);
  if (extras.length === 0) return null;
  if (job.stage !== 'pr') return [];
  const out: RepoConflict[] = [];
  if (job.prUrl !== null && job.prMerge?.state === 'conflicts') out.push({ repo: primaryName, extra: null, trunk: job.baseBranch, files: job.prMerge.files });
  for (const x of extras) {
    if (x.pr?.url != null && x.pr.merge?.state === 'conflicts') out.push({ repo: x.name, extra: x.name, trunk: x.baseBranch, files: x.pr.merge.files });
  }
  return out;
}

/** The repo's base branch (its PR's target): the job's own for the primary (`repo` null), an extra's for an extra. */
export function baseOf(job: Job, repo: string | null): string {
  return repo === null ? job.baseBranch : (extraNamed(job, repo)?.baseBranch ?? job.baseBranch);
}

/** A repo with the one thing the order check needs: whether merging it restarts ARIADNE. */
export interface OrderRepo {
  name: string;
  after: string | null;
  restarts: boolean;
}

/**
 * Why an order can't stand, or null (docs/multi-repo.md, "One pull request per repo, in an order"): a repo whose deploy recipe
 * restarts ARIADNE must merge last, because the restart quits the app and nothing may be left to merge after it. Judged on the
 * order as the owner fixed it (`after` names the repo that merges before; the list's own order, stable, otherwise), never on
 * one the step proposes. A loop is its own refusal. Pure.
 */
export function restartOrderProblem(repos: readonly OrderRepo[]): string | null {
  if (repos.length < 2) return null;
  const placed: OrderRepo[] = [];
  while (placed.length < repos.length) {
    const next = repos.find((r) => !placed.includes(r) && (r.after === null || placed.some((o) => o.name.toLowerCase() === (r.after as string).toLowerCase())));
    if (next === undefined) return `the repos' merge order has a loop (${repos.map((r) => r.name).join(', ')}): the owner's order can't be followed`;
    placed.push(next);
  }
  const names = placed.map((r) => r.name);
  const restarting = placed.findIndex((r) => r.restarts);
  if (restarting >= 0 && restarting < placed.length - 1) {
    const last = placed[placed.length - 1] as OrderRepo;
    return (
      `${(placed[restarting] as OrderRepo).name}'s deploy restarts ARIADNE, so it must merge last, but the order is ${names.join(', then ')}: ` +
      `the restart would quit the app with ${last.name}${placed.length - restarting > 2 ? ' and others' : ''} still to merge. ` +
      `Change the job's repo order so ${(placed[restarting] as OrderRepo).name} comes last, and plan again`
    );
  }
  return null;
}

/** A title's ending for repo `n` of `m` in merge order: "(2 of 3: beta)". */
export function prTitleEnding(n: number, m: number, repo: string): string {
  return `(${n} of ${m}: ${repo})`;
}

/**
 * The sentence a repo's PR body carries about its siblings, in words and no links (links to the others go on the card): the order, and
 * which repos merge before and after this one. `names` are the repos in merge order and `index` is this one's place.
 */
export function siblingNote(names: readonly string[], index: number): string {
  const lines = [`This is PR ${index + 1} of ${names.length} for one piece of work across ${names.length} repos. They merge in this order: ${names.join(', then ')}.`];
  const before = names.slice(0, index);
  const after = names.slice(index + 1);
  if (before.length > 0) lines.push(`${before.join(' and ')} must merge before this one.`);
  if (after.length > 0) lines.push(`${after.join(' and ')} ${after.length === 1 ? 'merges' : 'merge'} after it.`);
  return lines.join(' ');
}

// ---- The merge chain (MR8) -------------------------------------------------------------------------------------------------------

/** Where a merge chain stopped, and why: the repo's name (the primary's too), the reason in words, and when. */
export interface ChainStop {
  repo: string;
  reason: string;
  at: string;
}

/**
 * A job across repos merging all its PRs in the owner's order (docs/multi-repo.md, "One pull request per repo, in an order"). The
 * runner fills `primary` and `order` from repos.json and the stored `after` chain, never the window. `armed`: Merge when checks pass,
 * which waits for a repo's running checks instead of stopping on them. `stopped`: the chain stopped; nothing merges until Nick presses
 * Retry from that repo (Merge all again), or the deploy there is retried.
 */
export interface MergeChain {
  at: string;
  /** The primary's name as Nick uses it: the job stores a path. */
  primary: string;
  /** Every repo's name in merge order, the primary first. */
  order: string[];
  armed: boolean;
  stopped: ChainStop | null;
}

/** The extra a chain name stands for, or null when it is the primary's (an event's `repo` null). Case ignored. */
export function slotOfName(primary: string, name: string): string | null {
  return name.toLowerCase() === primary.toLowerCase() ? null : name;
}

/** The name Nick uses for a repo slot: an extra's own, the primary's from the chain. */
export function nameOfSlot(primary: string, slot: string | null): string {
  return slot === null ? primary : slot;
}

/** One repo's deploy: the primary's is the job's own field, an extra's is in its slot. */
export function deployOfRepo(job: Job, repo: string | null): Deploy | null {
  return repo === null ? (job.deploy ?? null) : (extraNamed(job, repo)?.pr?.deploy ?? null);
}

/** Every repo's deploy that exists, the primary first, with the slot it belongs to (null: the primary's). */
export function deploysOf(job: Job): { repo: string | null; deploy: Deploy }[] {
  const out: { repo: string | null; deploy: Deploy }[] = [];
  if (job.deploy != null) out.push({ repo: null, deploy: job.deploy });
  for (const x of extrasOf(job)) if (x.pr?.deploy != null) out.push({ repo: x.name, deploy: x.pr.deploy });
  return out;
}

/** A repo's PR has merged: the primary's merge read says so, an extra's slot does. */
export function repoMerged(job: Job, repo: string | null): boolean {
  return prOf(job, repo).state === 'merged';
}

/** A merged repo's deploy is settled: done, or there is none to run (no recipe, or deploy after merge off). */
export function deploySettled(d: Deploy | null): boolean {
  return d !== null && (d.state === 'done' || d.state === 'none');
}

/** A repo is finished with: merged, and its deploy settled. */
export function repoSettled(job: Job, repo: string | null): boolean {
  return repoMerged(job, repo) && deploySettled(deployOfRepo(job, repo));
}

/** Every repo of a job across repos is merged and deployed: the only way it reaches Done. A single-repo job is never this. */
export function allSettled(job: Job): boolean {
  const extras = extrasOf(job);
  return extras.length > 0 && repoSettled(job, null) && extras.every((x) => repoSettled(job, x.name));
}

/**
 * The job with one repo's own PR fields changed. An extra keeps them in its slot; the primary's are the job's own fields, so `merging`,
 * `mergeError`, `mergeWhenReady` and `deploy` go there, and `state: 'merged'` is recorded as the primary's merge read saying so
 * (`prMerge.pr`), as `primaryPrOf` reads it back. Nothing else is patched on the primary: its PR link and read are the machine's.
 */
export function withRepoPr(job: Job, repo: string | null, patch: Partial<RepoPr>): Job {
  if (repo !== null) return withExtraPr(job, repo, patch);
  const next: Job = { ...job };
  if ('merging' in patch) next.merging = patch.merging ?? null;
  if ('mergeError' in patch) next.mergeError = patch.mergeError ?? null;
  if ('mergeWhenReady' in patch) next.mergeWhenReady = patch.mergeWhenReady ?? null;
  if ('deploy' in patch) next.deploy = patch.deploy ?? null;
  if (patch.state === 'merged') next.prMerge = { state: 'mergeable', files: [], at: job.prMerge?.at ?? job.stageSince, pr: 'merged', checks: null };
  return next;
}

/** "a", "a and b", "a, b and c". */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * The stopped chain's card, in the owner's words: "Merged 1 of 3. Stopped at beta: <reason>. alpha merged and deployed; beta and gamma
 * still open." A repo merged whose deploy hasn't finished OK is said apart ("alpha merged, not deployed"), never as deployed. Pure.
 */
export function chainStopLine(job: Job, chain: MergeChain): string {
  const stop = chain.stopped;
  const slots = chain.order.map((name) => ({ name, slot: slotOfName(chain.primary, name) }));
  const done = slots.filter((s) => repoSettled(job, s.slot)).map((s) => s.name);
  const notDeployed = slots.filter((s) => repoMerged(job, s.slot) && !repoSettled(job, s.slot)).map((s) => s.name);
  const open = slots.filter((s) => !repoMerged(job, s.slot)).map((s) => s.name);
  const merged = done.length + notDeployed.length;
  const parts: string[] = [];
  if (done.length > 0) parts.push(`${listNames(done)} merged and deployed`);
  if (notDeployed.length > 0) parts.push(`${listNames(notDeployed)} merged, not deployed`);
  if (open.length > 0) parts.push(`${listNames(open)} still open`);
  const where = stop === null ? '' : ` Stopped at ${stop.repo}: ${stop.reason.replace(/[.\s]+$/, '')}.`;
  return `Merged ${merged} of ${chain.order.length}.${where} ${parts.join('; ')}.`;
}

/**
 * What a stopped chain does to the Jira ticket, said on its card ("Jira once"): nothing. The merged writes (notes, the ticket to Done) are
 * drafted only when the last repo is merged and deployed, so the ticket stays as it is and nothing more is written to it. Null for a job
 * with no ticket. True by construction: the machine asks for the merged moment only in `finishChain`.
 */
export function chainJiraNote(job: Job): string | null {
  if (job.ticketKey === null) return null;
  return `${job.ticketKey} stays as it is in Jira: nothing more is written to it until the last PR is merged and deployed.`;
}

/**
 * The help under the stopped card (and in the Merge all question): the honest gap, that nothing is reverted, and the owner's four ways on.
 */
export const CHAIN_HELP =
  "Merging several PRs is not atomic: ARIADNE merges them one at a time, so a chain that stops leaves the repos that already merged merged, " +
  'and between the check and the last merge another PR can land on a later repo. ARIADNE never reverts a merge: a revert is a change to a trunk, ' +
  "so it is a normal job of yours. From here you can fix the cause and Retry from the repo it stopped at, Bring up to date, mark a PR merged by hand " +
  '(It is merged, for that repo), or Cancel (open PRs stay open).';

/** What a chain's repo needs to say about its own merge in the one confirmation: its name, PR, trunk, and what follows the merge. */
export interface ChainStep {
  name: string;
  prUrl: string;
  trunk: string;
  /** "then deploy beta", "then ask whether to deploy beta", "then restart ARIADNE", or null: nothing is deployed. */
  follow: string | null;
  /** Merged by hand in its own host (not GitHub): the chain waits for it, it doesn't merge it. */
  byHand: boolean;
}

/** The confirmation before Merge all: "Merge 3 PRs in this order: alpha, then beta, then gamma?" with each PR and its follow-up deploy. */
export function mergeAllQuestion(steps: readonly ChainStep[], whenChecksPass = false): string {
  const when = whenChecksPass ? ', each once its checks pass' : '';
  const each = steps.map((s) => {
    const n = /\/(?:pull|pullrequest)\/(\d+)(?:[/?#]|$)/i.exec(s.prUrl)?.[1];
    const pr = n === undefined ? 'its PR' : `PR #${n}`;
    const tail = s.byHand ? `you merge ${pr} in its host and ARIADNE carries on once it sees it merged` : `${pr} into ${s.trunk}`;
    return `${s.name} (${tail}${s.follow === null ? '' : `, ${s.follow}`}${s.follow === null && !s.byHand ? ', nothing is deployed after' : ''})`;
  });
  return (
    `Merge ${steps.length} PR${steps.length === 1 ? '' : 's'} in this order${when}: ${each.join(', then ')}? ` +
    'Each merge, and the deploy that follows it, finishes before the next one starts. ' +
    'If one stops, the ones already merged stay merged: ARIADNE never reverts. Merging N PRs is not atomic.'
  );
}

/** Where a `Job` field stands for multi-repo: kept per repo from this part (`now`), or a later part's to move (`later`). */
export interface PerRepoField {
  field: keyof Job;
  /** `now`: an extra has its own, in `ExtraRepo` or `RepoPr`. `later`: stays one field until its part, which says how. */
  slot: 'now' | 'later';
  /** The part (MR1 to MR12) that makes it per-repo in behaviour. */
  part: string;
  why: string;
}

/**
 * Every `Job` field that has to become per-repo, found by reading the whole job model (docs/multi-repo.md, "Fields that
 * become per-repo"; `test/core/multirepo.test.ts` holds that page to this list). Each reads the same for a job with no
 * extras: the primary's value is the job's own field, unchanged.
 */
export const PER_REPO_FIELDS: readonly PerRepoField[] = [
  { field: 'repoPath', slot: 'now', part: 'MR1', why: 'each repo has its own checkout (`ExtraRepo.repoPath`)' },
  { field: 'baseBranch', slot: 'now', part: 'MR1', why: "each repo's own trunk (`ExtraRepo.baseBranch`)" },
  { field: 'prUrl', slot: 'now', part: 'MR7', why: 'one PR per repo (`RepoPr.url`)' },
  { field: 'prMerge', slot: 'now', part: 'MR7', why: "each PR's own merge read (`RepoPr.merge`, and its `state`)" },
  { field: 'prOpenedAt', slot: 'now', part: 'MR7', why: 'each PR is opened on its own (`RepoPr.openedAt`)' },
  { field: 'prDraft', slot: 'now', part: 'MR7', why: "an on-premises TFS repo's own fallback draft (`RepoPr.prDraft`)" },
  { field: 'deploy', slot: 'now', part: 'MR8', why: "each repo's own recipe, after its own merge (`RepoPr.deploy`, with the merge `sha`)" },
  { field: 'mergeWhenReady', slot: 'now', part: 'MR8', why: 'armed for each repo, merging in order as each passes (`RepoPr.mergeWhenReady`)' },
  { field: 'merging', slot: 'now', part: 'MR8', why: "each repo's merge is its own `gh pr merge` (`RepoPr.merging`)" },
  { field: 'mergeError', slot: 'now', part: 'MR8', why: "each repo's own refusal (`RepoPr.mergeError`)" },
  { field: 'mirrorIssues', slot: 'later', part: 'MR8', why: "a mirror is a remote of one repo: `MirrorIssue` gains the repo's name" },
  { field: 'planSize', slot: 'now', part: 'MR5', why: 'measured per repo and for the whole job (`PlanSize.job`)' },
  { field: 'sizeOverrides', slot: 'now', part: 'MR5', why: "each breach names its repo, or 'whole job' (`Breach.repo`, `Breach.wholeJob`)" },
  { field: 'outcome', slot: 'later', part: 'MR4', why: "a hand-off's branch is one per repo" },
];
