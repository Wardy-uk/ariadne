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
  { field: 'mirrorIssues', slot: 'later', part: 'MR7', why: "a mirror is a remote of one repo: `MirrorIssue` gains the repo's name" },
  { field: 'planSize', slot: 'now', part: 'MR5', why: 'measured per repo and for the whole job (`PlanSize.job`)' },
  { field: 'sizeOverrides', slot: 'now', part: 'MR5', why: "each breach names its repo, or 'whole job' (`Breach.repo`, `Breach.wholeJob`)" },
  { field: 'outcome', slot: 'later', part: 'MR4', why: "a hand-off's branch is one per repo" },
];
