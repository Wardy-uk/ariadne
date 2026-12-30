// The text commands the dev host and the desktop app both take: from the host's stdin, or from
// `npm run ctl -- <command>` (a localhost route that needs the running app's token, from <data>/control.json).

import { randomBytes } from 'node:crypto';
import { costCsv, costJobOf, costText, costView, jobCostText, jobCostView, parsePeriod } from './core/cost.js';
import { frictionCsv, frictionText, frictionView } from './core/friction.js';
import { FILE_MAX_CHARS, JOB_FILES, maskText } from './core/chat.js';
import { decisionLine, partialHeld, partialLine, partialOf, unmetOf, unverifiedOf } from './core/delivery.js';
import { type Job, holdsOf, restartHeld, waitsOnYou } from './core/job.js';
import { type ClaudeStep, type JobEvent, PR_OPEN_QUESTION, describeWait } from './core/machine.js';
import { extrasOf } from './core/multirepo.js';
import { currentPhase, describeProject, parseMove, progressLine } from './core/project.js';
import { FROM_HEADER, JOB_SESSION_HEADER, JOB_SESSION_REFUSED, type Place, TIERS, TIER_HEADER, type Tier, refusalOf, ruleOfCommand } from './core/reach.js';
import { signInLine } from './core/signin.js';
import { itemTitle } from './core/title.js';
import { parseDrafts } from './core/workitem.js';
import { oversizeLine } from './core/jobshape.js';
import { type WaitItem, deployStatus, mergeViewOf, outcomeLine, overrideLines, stepsOf, waitItems, waitLabel } from './app/board.js';
import { setupLine } from './app/setup.js';
import type { Setup } from './runner/setup.js';
import { type ExtraRoute, tallyApprovals } from './runner/approvals.js';
import { type ConfigFile, readConfig, setFeedbackField, setRepoField } from './runner/configedit.js';
import type { Exec } from './runner/exec.js';
import { type HandoverFile, readHandover } from './runner/handover.js';
import { notBuiltReport } from './runner/notbuilt.js';
import { type ItemEdit, type MoveAnswer, type Projects, projectsDir } from './runner/projects.js';
import type { Deploy } from './runner/deploy.js';
import type { Runner } from './runner/runner.js';
import type { TriageRuns } from './runner/triagerun.js';
import { triageRunsPanelOf } from './app/triageRunView.js';
import type { UpNext } from './runner/upnext.js';
import type { Store } from './store/store.js';
import { type UpdateView, updateLine } from './core/appupdate.js';

/** An installed copy's own updates, for `ctl upgrade` (the desktop app's, through main.ts; none in a checkout). */
export interface UpgradeControl {
  view(): UpdateView;
  check(): Promise<unknown>;
  /** Sets the update source. Returns why not, or null. */
  setSource(text: string): string | null;
  /** Restart to install: returns why not, or null once it has begun (it waits for running steps). */
  restart(): string | null;
}

/** What the backlog and settings verbs need beyond the runner and the store. */
export interface ControlExtras {
  /** The data folder: repos.json, feedback.json. */
  dataDir?: string;
  exec?: Exec;
  /** Add a repo, as the window's Add a repo does (by a clone URL, or a folder already cloned). Returns what to say. */
  addRepo?: (source: { url: string } | { folder: string }, kind: 'business' | 'personal') => Promise<string>;
  /** Triage runs (the desktop app's): `ctl triage-run start|stop|list|approve|skip`. None in the dev host. */
  triageRuns?: TriageRuns;
}

/** A control command: the line as typed, where it comes from (ctl's laptop unless said), and the tier the caller claims. */
export type ControlCommand = (line: string, say?: (line: string) => void, from?: Place, tier?: Tier) => Promise<string>;

/**
 * Returns a function that runs one command line, as typed, and returns what to print. Every command is first held to
 * the shared rule table (core/reach.ts) for where it comes from; a command from anywhere but the laptop's ctl has its
 * answer masked (secrets, emails, phone numbers) as the chat's snapshot is.
 */
export function control(
  runner: Runner,
  store: Store,
  quit: () => void,
  upNext?: UpNext,
  projects?: Projects,
  deploy?: Deploy,
  setup?: Pick<Setup, 'check'>,
  upgrade?: UpgradeControl,
  extras: ControlExtras = {},
): ControlCommand {
  return async (line, say, from = 'laptop', tier) => {
    const verb0 = line.split(/\s+/)[0] ?? '';
    const refused = refusalOf(from, ruleOfCommand(verb0, line.split(/\s+/).slice(1)), verb0, tier);
    if (refused !== null) return refused;
    const out = await command(line, say);
    return from === 'laptop' ? out : maskText(out);
  };

  async function command(line: string, say?: (line: string) => void): Promise<string> {
    const words = line.split(/\s+/);
    // `new --base <branch> ...` / `ticket --base <branch> ...`: start from that branch instead of the repo's trunk.
    let base: string | undefined;
    if (words[1] === '--base') base = words.splice(1, 2)[1];
    const [verb = '', ...rest] = words;
    const arg = (i: number): string => rest[i] ?? '';
    const tail = (from: number): string => rest.slice(from).join(' ');
    // A JSON argument (item-add, item-edit, item-move, add-repo, repo-set, feedback-set): the rest of the line as typed,
    // so a request's spacing and line breaks are kept.
    const json = (): Record<string, unknown> | string => {
      try {
        const v: unknown = JSON.parse(line.slice(verb.length).trim() || 'null');
        return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : `${verb} takes a JSON object`;
      } catch (err) {
        return `${verb}: that isn't JSON (${err instanceof Error ? err.message : String(err)})`;
      }
    };
    const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
    // The line after the verb and `n` more words, as typed: an answer's or a note's spacing and line breaks are kept.
    const asTyped = (n: number): string => line.replace(new RegExp(`^\\s*\\S+(?:\\s+\\S+){${n}}\\s?`), '').trim();
    const send = (event: JobEvent): string => runner.dispatch(arg(0), event) ?? 'ok';
    // Who Carry on anyway is recorded as: the Jira account confirmed on Setup, else "you".
    const who = (): string => store.confirmedAccounts().find((a) => a.tool === 'twg')?.name.trim() || 'you';
    try {
      switch (verb) {
        case 'new':
        case 'ticket': {
          const ticketKey = verb === 'ticket' ? arg(0) : null;
          const [repo, request] = verb === 'ticket' ? [arg(1), tail(2)] : [arg(0), tail(1)];
          if (!repo || !request) return 'usage: new [--base <branch>] <repo> <request> | ticket [--base <branch>] <KEY> <repo> <request>';
          const id = `${(ticketKey ?? 'job').toLowerCase()}-${randomBytes(3).toString('hex')}`;
          const input = { id, request, kind: ticketKey ? ('ticket' as const) : ('build' as const), ticketKey, repoPath: repo };
          const job = await runner.add(base === undefined ? input : { ...input, baseBranch: base });
          return `added ${id}, base ${job.baseBranch} (change it with: base ${id} <branch>)`;
        }
        case 'upnext': {
          // `upnext`, `upnext refresh`, `upnext skip <KEY>`, `upnext not-mine <KEY>`, and `upnext others`, the yes
          // to tickets not assigned to Nick once none of his is left. Start one with `ticket`.
          if (!upNext) return 'Up next runs in the app, not the dev host';
          if (arg(0) === 'refresh') await upNext.refresh();
          else if (arg(0) === 'skip') upNext.skip(arg(1));
          else if (arg(0) === 'not-mine') upNext.notMine(arg(1));
          else if (arg(0) === 'others') upNext.allowOthers();
          const v = upNext.view();
          const s = v.suggestion;
          return [
            s
              ? `${s.candidate.key} ${s.candidate.summary}\n  ${s.reason}`
              : v.askOthers > 0
                ? `none of yours left: ${v.askOthers} other${v.askOthers === 1 ? '' : 's'} waiting (upnext others to see them)`
                : v.reading
                  ? 'reading Jira…'
                  : 'nothing to suggest',
            ...(v.error ? [`  note: ${v.error}`] : []),
            `  read ${v.readAt ?? 'never'}`,
          ].join('\n');
        }
        case 'project': {
          // `project` lists the projects; `project <name>` (the rest of the line, so a name may have spaces) lists
          // that project's planned jobs. It only lists: keep going is turned on in the window, by Nick.
          if (!projects) return 'projects are not set up here';
          const name = tail(0).trim();
          if (!name) {
            const all = projects.views();
            const lines = all.projects.map(
              (p) => `${p.name}  keep going ${p.keepGoing ? 'on' : 'off'}  ${p.phases.map((ph) => `${ph.name}: ${progressLine(ph.progress)}`).join('; ')}`,
            );
            for (const e of all.errors) lines.push(`${e.file}: ${e.reason}`);
            return lines.join('\n') || `no projects: add one as a .json file in ${projectsDir('<data>')}`;
          }
          const view = projects.view(name);
          return view ? describeProject(view) : `no project called ${name}`;
        }
        case 'start': {
          // `start <project> <item>`: Nick's Start on a planned job. The item is the last word and the project the
          // words before it (a name may have spaces). It is `Projects.start`, the one implementation the window's
          // button and the phone share, so its refusals are the button's reasons; it returns once the job is added.
          // No --anyway: Start anyway stays the window's.
          const item = rest[rest.length - 1] ?? '';
          const name = rest.slice(0, -1).join(' ');
          if (!name || !item) return 'usage: start <project> <item>';
          if (!projects) return 'projects are not set up here';
          // A busy repo queues the start (it runs when the repo frees, keep going or not); only a true refusal is refused.
          const said = await projects.startRequest(name, item, false);
          const shown = projects.view(name)?.name ?? name;
          if ('refused' in said) return said.refused;
          if ('queued' in said) {
            const repo = projects.view(name)?.phases.flatMap((p) => p.jobs).find((j) => j.id === item)?.repo ?? 'its repo';
            return `queued ${item} of ${shown}: waiting for ${repo} (behind ${said.behind}); it starts when the repo frees`;
          }
          return `started ${item} of ${shown}: its job is added and runs on its own`;
        }
        case 'queue': {
          // The queued starts in the order they will run. It only reads.
          if (!projects) return 'projects are not set up here';
          const queue = projects.queueView();
          if (queue.length === 0) return 'nothing queued';
          return queue
            .map((q) => `${q.place}. ${q.project}/${q.plannedId}  ${q.repo}  ${q.behind !== null ? `behind ${q.behind}` : q.line}${q.anyway ? '  [anyway]' : ''}  since ${q.at}  ${q.title}`)
            .join('\n');
        }
        case 'unqueue': {
          // `unqueue <project> <item>`: Take it off the queue, as the button does. The item is the last word.
          const item = rest[rest.length - 1] ?? '';
          const name = rest.slice(0, -1).join(' ');
          if (!name || !item) return 'usage: unqueue <project> <item>';
          if (!projects) return 'projects are not set up here';
          return projects.unqueue(name, item) ?? `took ${item} of ${projects.view(name)?.name ?? name} off the queue`;
        }
        case 'goals':
          // Each goal's rank, progress, next job and waiting count. It only reads: goals are made and ranked in their notes.
          return projects ? projects.goalsText() : 'goals are not set up here';
        case 'triage-run': {
          // `triage-run start <max-tickets> <max-spend> <KEY>...`, `stop`, `approve|skip <run> <KEY>`, and `list` (the default).
          // Jira is only read; approving drafts the verdict's card once no run goes, and writes nothing.
          const runs = extras.triageRuns;
          if (!runs) return 'triage runs are in the app, not the dev host';
          const sub = arg(0) || 'list';
          if (sub === 'start') {
            if (rest.length < 4) return 'usage: triage-run start <max-tickets> <max-spend> <KEY>...';
            const said = runs.start(rest.slice(3).join(' '), arg(1), arg(2));
            return 'refused' in said ? said.refused : `started ${said.id}: it reads each ticket, then triages them oldest first`;
          }
          if (sub === 'stop') return runs.stop() ?? 'stopped: a job already running is left to finish';
          if (sub === 'approve' || sub === 'skip') {
            if (rest.length !== 3) return `usage: triage-run ${sub} <run> <KEY>`;
            return (sub === 'approve' ? runs.approve(arg(1), arg(2)) : runs.skip(arg(1), arg(2))) ?? `${sub === 'approve' ? 'approved' : 'skipped'} ${arg(2).toUpperCase()}`;
          }
          if (sub !== 'list') return 'usage: triage-run start|stop|list|approve|skip';
          const panel = triageRunsPanelOf(store.triageRuns(), (id) => store.triageItems(id), store.allJobs(), (id) => store.runsFor(id), null);
          if (panel.runs.length === 0) return 'no triage runs';
          return panel.runs
            .map((r) => [`${r.id}  ${r.line}`, ...r.rows.map((x) => `  ${x.key}  ${x.outcome}${x.decided ? `  [${x.decided}]` : ''}${x.jobId ? `  ${x.jobId}` : ''}`)].join('\n'))
            .join('\n');
        }
        case 'deploy': {
          // The deploy after a merge: `deploy <job> yes` (also Retry and Deploy now) or `deploy <job> not-now`. The
          // second word tells it from `deploy <repo> <sha>`: a sha is hex, and these words aren't.
          if (['yes', 'retry', 'not-now'].includes(arg(1))) {
            if (rest.length !== 2) return 'usage: deploy <job> yes|retry|not-now';
            return send({ type: 'DeployAnswered', choice: arg(1) === 'not-now' ? 'not-now' : 'yes' });
          }
          // `deploy <repo> <sha> [--dry-run]`: puts one commit live by the repo's recipe in repos.json. Each step's
          // line goes to `say` as it ends; without one (no stream), the lines come back with the closing ones.
          const dryRun = rest.includes('--dry-run');
          const [repo, sha, extra] = rest.filter((w) => w !== '' && w !== '--dry-run');
          if (!repo || !sha || extra !== undefined) return 'usage: deploy <repo> <sha> [--dry-run]';
          if (!deploy) return 'deploy is not set up here';
          const lines: string[] = [];
          const last = await deploy(repo, sha, dryRun, say ?? ((l) => lines.push(l)));
          return [...lines, last].join('\n');
        }
        case 'setup': {
          // The Setup screen in text: every row checked now, a line each. Install and Sign in are the window's (they
          // open a Terminal tab the engineer watches).
          if (!setup) return 'setup is not set up here';
          return (await setup.check()).map(setupLine).join('\n');
        }
        case 'jobs': {
          // Cleared jobs are off the board; `jobs --all` lists them too.
          const all = arg(0) === '--all';
          return store.allJobs().filter((j) => all || j.cleared === null).map(describe).join('\n') || 'no jobs';
        }
        case 'job': {
          // `job <id>`: one job as the job screen has it: its card, its steps, and a running step's last calls. Reads only.
          const job = store.getJob(arg(0));
          if (!job) return `no job ${arg(0)}`;
          const steps = stepsOf(job, store.runsFor(job.id)).map(
            (s) => `  ${s.name}: ${s.state}${s.runs > 0 ? ` · ${s.runs} run${s.runs === 1 ? '' : 's'}${s.model ? ` · ${s.model}, ${s.effort ?? '?'}` : ''}` : ''}`,
          );
          const live = runner.activity()[job.id];
          const calls = (live?.calls ?? []).slice(-5).map((c) => `  ${c.at} ${c.text}`);
          return [
            itemTitle(job),
            describe(job),
            'steps:',
            ...steps,
            ...(live ? [`last sign of life: ${live.lastEventAt ?? 'none seen yet'}`, ...(calls.length > 0 ? ['last calls:', ...calls] : [])] : []),
          ].join('\n');
        }
        case 'waits':
          // The cards waiting on Nick, in the window's own words, each with the answers that press it. Reads only.
          return store
            .allJobs()
            .filter((j) => j.cleared === null && (waitsOnYou(j) || restartHeld(j.deploy)))
            .map((j) => [`${j.id}  ${itemTitle(j)}`, ...waitItems(j).map((w) => `  ${waitLabel(w)}\n    answers: ${answersOf(w)}`), ...(restartHeld(j.deploy) ? ['  Restart held, waiting for running steps\n    answers: act_restart_now (ctl: restart-now <job>)'] : [])].join('\n'))
            .join('\n') || 'nothing waits on you';
        case 'file': {
          // `file <job> <name>`: one of the job's handover files (brief, plan, findings, hand-off…), masked. Reads only.
          const name = arg(1).endsWith('.md') ? arg(1) : `${arg(1)}.md`;
          if (!(JOB_FILES as readonly string[]).includes(name)) return `usage: file <job> ${JOB_FILES.map((f) => f.replace(/\.md$/, '')).join('|')}`;
          const job = store.getJob(arg(0));
          if (!job) return `no job ${arg(0)}`;
          const w = store.getWorkspace(job.id);
          const content = w ? readHandover(w.worktree, name as HandoverFile) : null;
          if (content === null) return `${job.id} has no ${name}${w ? '' : ' (its worktree is gone)'}`;
          return maskText(content.length > FILE_MAX_CHARS ? `${content.slice(0, FILE_MAX_CHARS)}\n[cut: the rest is left out]` : content);
        }
        case 'config':
          // `config repos|feedback`: the file with key-like fields left out and the rest masked. Reads only.
          if (arg(0) !== 'repos' && arg(0) !== 'feedback') return 'usage: config repos|feedback';
          if (!extras.dataDir) return 'config is not set up here';
          return readConfig(extras.dataDir, arg(0) as ConfigFile);
        case 'item-add': {
          // `item-add {"project","request","repo","doneWhen","moscow"?,"dependsOn"?,"ticket"?,"phase"?,"confirmed"?}`: Add a job's own
          // code (`Projects.add`) and checks, into the named phase or the project's current one. Plans; never starts.
          if (!projects) return 'projects are not set up here';
          const a = json();
          if (typeof a === 'string') return a;
          const view = projects.view(text(a.project));
          if (!view) return `no project called ${text(a.project)}`;
          const phase = text(a.phase) || currentPhase(view)?.name;
          if (!phase) return `${view.name} has no phase yet: name one with "phase"`;
          const drafts = parseDrafts([{ moscow: 'should', dependsOn: [], ...a, project: undefined, phase: undefined, confirmed: undefined }]);
          if (drafts === null) return 'item-add needs "request", "repo" and "doneWhen" as text, "moscow" (must, should, could or wont) and "dependsOn" as a list of ids';
          let added = '';
          const said = projects.add(view.name, phase, drafts, (ids) => (added = ids.join(', ')), a.confirmed === true);
          return said ?? `added ${added} to ${view.name} (${phase}): it is offered, not started`;
        }
        case 'item-edit': {
          // `item-edit {"project","item","request"?,"doneWhen"?,"moscow"?,"dependsOn"?,"confirmed"?}`: `Projects.edit`.
          if (!projects) return 'projects are not set up here';
          const a = json();
          if (typeof a === 'string') return a;
          const edit: ItemEdit = {};
          for (const f of ['request', 'doneWhen', 'moscow', 'dependsOn'] as const) if (a[f] !== undefined) (edit as Record<string, unknown>)[f] = a[f];
          if (Object.keys(edit).length === 0) return 'item-edit: give at least one of "request", "doneWhen", "moscow", "dependsOn"';
          const said = projects.edit(text(a.project), text(a.item), edit, a.confirmed === true);
          return moveSaid(said, `edited ${text(a.item)}`);
        }
        case 'item-move': {
          // `item-move {"project","item","step":"up"|"down"}` (or "rate", or "to"), as the window's ▲ / ▼ and drag: `Projects.move`.
          if (!projects) return 'projects are not set up here';
          const a = json();
          if (typeof a === 'string') return a;
          const move = parseMove(a.move ?? { step: a.step, rate: a.rate, to: a.to });
          if (move === null) return 'item-move needs "step": "up" or "down" (or "rate", or "to")';
          return moveSaid(projects.move(text(a.project), text(a.item), move, a.confirmed === true), `moved ${text(a.item)}`);
        }
        case 'skip': {
          // `skip <project> <item>`: the offer's Skip, for 24 hours (`Projects.skip`). The item is the last word.
          const item = rest[rest.length - 1] ?? '';
          const name = rest.slice(0, -1).join(' ');
          if (!name || !item) return 'usage: skip <project> <item>';
          if (!projects) return 'projects are not set up here';
          return projects.skip(name, item) ?? `skipped ${item} for 24 hours`;
        }
        case 'keep-going': {
          // `keep-going <project> on|off`: the project's switch, as the window's (`Projects.setKeepGoing`).
          const onOff = rest[rest.length - 1] ?? '';
          const name = rest.slice(0, -1).join(' ');
          if (!name || (onOff !== 'on' && onOff !== 'off')) return 'usage: keep-going <project> on|off';
          if (!projects) return 'projects are not set up here';
          return projects.setKeepGoing(name, onOff === 'on') ?? `keep going ${onOff} for ${projects.view(name)?.name ?? name}`;
        }
        case 'add-repo': {
          // `add-repo {"url" | "folder", "kind": "business"|"personal"}`: the window's Add a repo, with its checks.
          if (!extras.addRepo) return 'Add a repo runs in the app, not here';
          const a = json();
          if (typeof a === 'string') return a;
          if (a.kind !== 'business' && a.kind !== 'personal') return 'Say whether it is a business repo or a personal one: "kind": "business" or "personal"';
          if (text(a.url) === '' && text(a.folder) === '') return 'add-repo needs "url" (to clone) or "folder" (already cloned)';
          return extras.addRepo(text(a.url) ? { url: text(a.url) } : { folder: text(a.folder) }, a.kind);
        }
        case 'repo-set': {
          // `repo-set {"repo","field","value"}` (value null removes it): one field of one repo's entry, checked, backed up.
          if (!extras.dataDir || !extras.exec) return 'repos.json is not set up here';
          const a = json();
          if (typeof a === 'string') return a;
          if (!text(a.repo) || !text(a.field) || !('value' in a)) return 'usage: repo-set {"repo": "<name>", "field": "<field>", "value": <JSON or null>}';
          return (await setRepoField(extras.exec, extras.dataDir, text(a.repo), text(a.field), a.value)) ?? `set ${text(a.field)} of ${text(a.repo)} (the old repos.json is kept in backups)`;
        }
        case 'feedback-set': {
          // `feedback-set {"field","value"}`: one field of feedback.json, checked, backed up.
          if (!extras.dataDir) return 'feedback.json is not set up here';
          const a = json();
          if (typeof a === 'string') return a;
          if (!text(a.field) || !('value' in a)) return 'usage: feedback-set {"field": "<field>", "value": <JSON or null>}';
          return setFeedbackField(extras.dataDir, text(a.field), a.value) ?? `set ${text(a.field)} in feedback.json (the old file is kept in backups)`;
        }
        case 'clear': {
          // `clear <job> [--anyway]`, or `clear --done` for every done job that can go.
          if (arg(0) === '--done') {
            const done = store.allJobs().filter((j) => j.stage === 'done' && j.cleared === null);
            const kept = done.flatMap((j) => {
              const refused = runner.dispatch(j.id, { type: 'Clear' });
              return refused === null ? [] : [`  ${j.id} (${j.request.slice(0, 60)}): ${refused}`];
            });
            const cleared = done.length - kept.length;
            return [`cleared ${cleared} done job(s)`, ...(kept.length > 0 ? ['not cleared:', ...kept] : [])].join('\n');
          }
          if (!arg(0)) return 'usage: clear <job> [--anyway] | clear --done';
          const refused = runner.dispatch(arg(0), { type: 'Clear', anyway: arg(1) === '--anyway' });
          if (refused === PR_OPEN_QUESTION) return `${arg(0)}: ${refused} (yes: clear ${arg(0)} --anyway)`;
          return refused ?? `cleared ${arg(0)}: off the board, its worktrees are being removed; the record stays`;
        }
        case 'runs':
          return store
            .runsFor(arg(0))
            .map(
              (r) =>
                `${r.step} ${r.sessionId} ${r.outcome ?? 'running'} model=${r.model ?? '?'}/${r.effort ?? '?'} ran=${r.modelUsed ?? '?'} apiKeySource=${r.apiKeySource} turns=${r.numTurns} ms=${r.durationMs} ~$${r.costUsd} claude=${r.claudeVersion ?? '?'} ${r.claudePath ?? ''}`,
            )
            .join('\n');
        case 'cost': {
          // `cost [<job>] [--period today|7d|30d|all] [--csv]`: what the runs consumed, as API-equivalent cost (Claude's
          // list-price estimate: on a seat, not a bill). Reads the store's runs only; it never asks a session for a figure.
          const at = rest.indexOf('--period');
          const period = at < 0 ? '7d' : (rest[at + 1] ?? '');
          if (parsePeriod(period) === null) return 'usage: cost [<job>] [--period today|7d|30d|all] [--csv]';
          const jobId = rest.find((w, i) => !w.startsWith('--') && i !== (at < 0 ? -1 : at + 1));
          const jobs = store.allJobs().map(costJobOf);
          const runs = store.allRuns();
          if (rest.includes('--csv')) return costCsv(jobId === undefined ? runs : runs.filter((r) => r.jobId === jobId), jobs);
          if (jobId === undefined) return costText(costView(jobs, runs, parsePeriod(period) ?? '7d', Date.now()));
          const job = jobs.find((j) => j.id === jobId);
          return job ? jobCostText(jobId, jobCostView(job, runs)) : `no job ${jobId}`;
        }
        case 'friction': {
          // `friction [<job>] [--period today|7d|30d|all] [--csv]`: whether each guardrail pays its way (src/core/friction.ts),
          // read from what the store already keeps. It only reports and suggests: no rule, repos.json or setting is changed.
          const at = rest.indexOf('--period');
          const period = at < 0 ? '7d' : (rest[at + 1] ?? '');
          const parsed = parsePeriod(period);
          if (parsed === null) return 'usage: friction [<job>] [--period today|7d|30d|all] [--csv]';
          const jobId = rest.find((w, i) => !w.startsWith('--') && i !== (at < 0 ? -1 : at + 1));
          const jobs = store.allJobs();
          if (jobId !== undefined && !jobs.some((j) => j.id === jobId)) return `no job ${jobId}`;
          const view = frictionView({ jobs, approvals: store.allApprovals(), runs: store.allRuns(), checks: store.safetyChecks() }, parsed, Date.now(), jobId ?? null);
          return rest.includes('--csv') ? frictionCsv(view) : frictionText(view);
        }
        case 'approve':
        case 'deny':
          return runner.answerApproval(arg(0), verb === 'approve') ?? 'ok';
        case 'answer':
          return send({ type: 'QuestionAnswered', answer: asTyped(1) });
        case 'tell':
          return runner.sendMessage(arg(0), tail(1)) ?? 'ok';
        case 'plan-ok':
          return send({ type: 'PlanApproved' });
        case 'plan-back':
          return send({ type: 'PlanRejected', feedback: asTyped(1) });
        case 'pr-ok':
          return send({ type: 'OpenPrApproved' });
        case 'findings': {
          // Presses the findings card, so the choice is required: `findings <job>` alone once pressed Fix again.
          const choice = arg(1);
          if (choice !== 'fix-again' && choice !== 'open-pr-anyway') return 'usage: findings <job> fix-again|open-pr-anyway (to read them: file <job> findings)';
          return send({ type: 'FindingsDecision', choice });
        }
        case 'pr-found': {
          const choice = arg(1);
          if (choice !== 'carry-on' && choice !== 'start-again') return 'usage: pr-found <job> carry-on|start-again';
          return send({ type: 'PrFoundDecision', choice });
        }
        case 'size':
          // `size <job> handoff|carry-on`: the size card's two buttons. Carry on is recorded as the engineer, by name when
          // the app knows one.
          if (arg(1) !== 'handoff' && arg(1) !== 'carry-on') return 'usage: size <job> handoff|carry-on';
          return send(arg(1) === 'handoff' ? { type: 'SizeHandOff' } : { type: 'SizeCarryOn', by: who() });
        case 'accept-partial':
          // `accept-partial <job>`: Accept as complete on a Partial job, recorded as the engineer (by name when the app knows one).
          if (rest.length !== 1) return 'usage: accept-partial <job>';
          return send({ type: 'PartialAccepted', by: who() });
        case 'follow-up': {
          // `follow-up <job>`: Add follow-up on a Partial job: one planned item for what it left undone, depending on it. Only plans.
          if (rest.length !== 1) return 'usage: follow-up <job>';
          if (!projects) return 'projects are not set up here';
          const made = projects.addFollowUp(arg(0));
          if ('refused' in made) return made.refused;
          const said = runner.dispatch(arg(0), { type: 'FollowUpAdded', by: who(), id: made.id });
          return said ?? `added ${made.id} to ${made.project}: it depends on ${arg(0)}, is offered and is not started`;
        }
        case 'not-built': {
          // Merged jobs from before delivery accounting whose PR description says something was left out, to read by hand.
          if (!extras.exec) return 'not-built needs gh: it runs in the app, not here';
          return notBuiltReport(extras.exec, store.allJobs());
        }
        case 'resume':
          return send({ type: 'Resume' });
        case 'retry-on-opus':
          return send({ type: 'RetryOnOpus' });
        case 'hard':
          if (arg(1) !== 'on' && arg(1) !== 'off') return 'usage: hard <job> on|off';
          return send({ type: 'SetHard', hard: arg(1) === 'on' });
        case 'cancel': {
          const refused = runner.dispatch(arg(0), { type: 'Cancel' });
          return refused ?? `cancelled ${arg(0)}: its step is stopped and its worktrees are being removed; the record stays`;
        }
        case 'approvals': {
          const records = store.approvalsFor(arg(0));
          if (records.length === 0) return 'no prompts';
          return [tallyApprovals(records), '', ...records.map((a) => `${a.askedAt} ${a.step} ${a.summary} -> ${a.answer ?? 'no answer'}`)].join('\n');
        }
        case 'base':
          return send({ type: 'BaseChanged', branch: arg(1) });
        // Dev only, for checks: hold a job before a step, change its branch, then release it.
        case 'hold':
          return runner.hold(arg(0), arg(1) as ClaudeStep) ?? `holding ${arg(0)} before its next ${arg(1)}`;
        case 'release':
          return runner.release(arg(0)) ?? 'ok';
        case 'jira-ok':
          // `jira-ok <job> <write> [the note as edited]`
          return send(tail(2) ? { type: 'JiraWriteApproved', id: arg(1), value: tail(2) } : { type: 'JiraWriteApproved', id: arg(1) });
        case 'jira-skip':
          return send({ type: 'JiraWriteSkipped', id: arg(1) });
        case 'jira':
          return (
            (store.getJob(arg(0))?.jiraWrites ?? [])
              .map((w) => `${w.id} ${w.state}: ${w.title}${w.result ? ` (${w.result})` : ''}${w.kind === 'internal-note' ? `\n  ${w.value.replace(/\n/g, '\n  ')}` : ''}`)
              .join('\n') || 'no Jira writes'
          );
        case 'merged':
          // Read fresh first, as the window's "It is merged" is: refused while the PR conflicts.
          // A job across repos: the extra repo's name after the job (none: the primary's).
          return (await runner.markMerged(arg(0), arg(1) === '' ? null : arg(1))) ?? 'ok';
        case 'pr-state': {
          // Reads now whether the job's PR can merge, and says what the job holds.
          await runner.readJobPrMerges(arg(0), { force: true });
          const job = store.getJob(arg(0));
          const m = job?.prMerge;
          const first = m ? `${m.state}${m.files.length > 0 ? `: ${m.files.join(', ')}` : ''} (read ${m.at})` : 'not read: no PR is open with no step on it';
          // A job across repos: each extra repo's PR on its own line, named.
          const more = (job ? extrasOf(job) : []).map((x) => `${x.name}: ${x.pr?.merge ? `${x.pr.merge.state}${x.pr.merge.files.length > 0 ? `: ${x.pr.merge.files.join(', ')}` : ''} (read ${x.pr.merge.at})` : 'not read'}`);
          return more.length > 0 ? [first, ...more].join('\n') : first;
        }
        case 'merge':
          // Nick's Merge from the command line: read fresh, merged only if safe. Typing it is his click: no second ask.
          if (!arg(0)) return 'usage: merge <job>';
          return (await runner.mergeNow(arg(0))) ?? `merged ${arg(0)}: it moves on to Done and its deploy`;
        case 'merge-when-checks-pass': {
          if (!arg(0) || (arg(1) !== '' && arg(1) !== 'cancel')) return 'usage: merge-when-checks-pass <job> [cancel]';
          const on = arg(1) !== 'cancel';
          return (await runner.mergeWhenReady(arg(0), on)) ?? (on ? `${arg(0)} merges by itself once its required checks pass` : 'cancelled');
        }
        case 'update':
          // A job across repos names the repo whose PR to bring up to date; none is the primary's.
          return send(arg(1) === '' ? { type: 'BringUpToDate' } : { type: 'BringUpToDate', repo: arg(1) });
        case 'leave-update':
          return send({ type: 'LeaveUpdate' });
        case 'restart-now':
          // Restart now on a held restart: typing it is Nick's Yes, as with merge. Each running step stops with Resume.
          if (!arg(0)) return 'usage: restart-now <job>';
          return runner.restartNow(arg(0)) ?? `stopping the running steps: ARIADNE restarts with ${arg(0)}'s commit`;
        // A new repo's card: make the remote and push main, or keep the repo local and end the job.
        case 'remote-yes':
        case 'remote-no':
          return send({ type: 'CreateRemoteAnswered', yes: verb === 'remote-yes' });
        case 'upgrade': {
          // ARIADNE's own update ("upgrade": `update <job>` is Bring up to date). `upgrade` says where updates come
          // from and how they stand; `upgrade check`, `upgrade source <[HOST/]OWNER/REPO>`, `upgrade restart`.
          if (!upgrade) return 'ARIADNE updates itself only as an installed copy: a checkout updates with npm run update';
          if (arg(0) === 'check') await upgrade.check();
          else if (arg(0) === 'source') {
            const why = upgrade.setSource(arg(1));
            if (why) return why;
          } else if (arg(0) === 'restart') {
            const why = upgrade.restart();
            if (why) return why;
          } else if (arg(0)) return 'usage: upgrade [check | source <[HOST/]OWNER/REPO> | restart]';
          const v = upgrade.view();
          return [
            `version ${v.current}`,
            `source  ${v.source}${v.sourceError ? `  (${v.sourceError})` : ''}`,
            `state   ${updateLine(v.state)}`,
            `checked ${v.checkedAt ?? 'not yet'}`,
          ].join('\n');
        }
        case 'quit':
          setTimeout(quit, 100); // after this reply has gone
          return 'bye';
        default:
          return 'commands: new, ticket, base, deploy, jobs, job, waits, file, config, project, setup, upgrade, runs, approvals, approve, deny, answer, tell, plan-ok, plan-back, size, pr-ok, findings, pr-found, remote-yes, remote-no, resume, cancel, clear, start, queue, unqueue, skip, keep-going, item-add, item-edit, item-move, add-repo, repo-set, feedback-set, merge, merge-when-checks-pass, merged, pr-state, update, leave-update, restart-now, hold, release, quit';
      }
    } catch (err) {
      return `error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}

/** A move's or edit's answer in words: done, why not, or the question to confirm. */
function moveSaid(said: MoveAnswer, done: string): string {
  if (said === null) return done;
  return typeof said === 'string' ? said : `${said.ask} (send it again with "confirmed": true to go ahead)`;
}

/**
 * The answers that press a waiting card, by MCP tool (and ctl verb). Every card the server can't answer says to answer
 * it in the window, so nothing is guessed.
 */
export function answersOf(w: WaitItem): string {
  switch (w.kind) {
    case 'approval':
      return `act_approve_prompt or act_deny_prompt with approval ${w.approval.id} (ctl: approve|deny <approval>)`;
    case 'question':
      return 'act_answer_question (ctl: answer <job> <text>)';
    case 'approve-plan':
      return 'act_approve_plan or act_send_plan_back with a note (ctl: plan-ok <job> | plan-back <job> <note>)';
    case 'open-pr':
      return 'act_open_pr (ctl: pr-ok <job>)';
    case 'findings-remain':
      return 'act_findings_decision fix-again or open-pr-anyway (ctl: findings <job> fix-again|open-pr-anyway)';
    case 'size-limit':
      return 'act_size_decision handoff or carry-on (ctl: size <job> handoff|carry-on)';
    case 'deploy':
      return 'act_deploy yes (Deploy now, Retry) or not-now (ctl: deploy <job> yes|not-now)';
    default:
      return 'in the window';
  }
}

function describe(job: Job): string {
  const state = job.running ? `running ${job.step}` : (job.step ?? '');
  const lines = [
    `${job.id}  ${job.stage}  ${state}${waitsOnYou(job) ? '  WAITS ON YOU' : ''}  base ${job.baseBranch}  ${(job.request.split('\n')[0] ?? '').slice(0, 60)}`,
  ];
  if (job.project) lines.push(`    project: ${job.project.project} · ${job.project.plannedId}`);
  if (job.waiting) lines.push(`    waiting: ${describeWait(job.waiting)}`);
  for (const a of job.approvals) lines.push(`    approval ${a.id}: ${a.summary}`);
  if (job.stopped) lines.push(`    stopped: ${job.stopped.reason}`);
  for (const hold of holdsOf(job)) lines.push(`    ${signInLine(hold)} (Setup screen, or: setup)`);
  if (job.closed) lines.push(`    ended: ${job.closed.reason}`);
  const outcome = outcomeLine(job);
  if (outcome) lines.push(`    ${outcome}`);
  for (const line of overrideLines(job)) lines.push(`    ${line}`);
  const oversize = oversizeLine(job);
  if (oversize !== null) lines.push(`    ${oversize}`);
  // Partial: it delivered less than its Done-when asked for. The items not met, then the claims that didn't check out and Nick's decision.
  const partial = partialOf(job);
  if (partial) {
    lines.push(`    ${partialLine(partial).toUpperCase()}${partialHeld(job) ? '  (waits on you: accept-partial or follow-up)' : ''}`);
    for (const u of unmetOf(partial)) lines.push(`      not delivered: ${u}`);
  }
  for (const u of unverifiedOf(job.delivery)) lines.push(`    unverified: ${u}`);
  if (job.delivery?.decision) lines.push(`    ${decisionLine(job.delivery.decision)}`);
  if (job.cleared) lines.push(`    cleared ${job.cleared.at}${job.cleared.auto ? ' (auto)' : ''}`);
  if (job.prUrl) lines.push(`    PR: ${job.prUrl}`);
  if (job.prMerge?.state === 'conflicts') lines.push(`    conflicts with ${job.baseBranch}: ${job.prMerge.files.join(', ') || 'files not known'}`);
  const merge = mergeViewOf(job);
  if (merge?.kind === 'merge') {
    const line = merge.merging ? 'merging' : merge.armed ? (merge.armedLine ?? 'merges when checks pass') : (merge.block ?? 'can merge now (merge <job>)');
    lines.push(`    merge: ${line}${merge.error ? ` (last try: ${merge.error})` : ''}`);
  }
  for (const w of job.jiraWrites) lines.push(`    jira ${w.id} ${w.state}: ${w.title}${w.result ? ` (${w.result})` : ''}`);
  const deploy = deployStatus(job);
  if (deploy !== null) lines.push(`    deploy ${job.deploy?.state}: ${deploy}${job.deploy?.log ? ` (log ${job.deploy.log})` : ''}`);
  for (const s of job.deploy?.steps ?? []) lines.push(`      ${s.state} ${s.line}`);
  return lines.join('\n');
}

/**
 * The control route for the runner's server: POST /control with the run's token. The answer streams: any line a
 * command says as it goes (a deploy's steps) is written at once, and the command's own answer ends the reply, so a
 * long command never leaves ctl waiting on silence.
 */
export function controlRoute(token: string, run: (line: string, say: (line: string) => void, from?: Place, tier?: Tier) => Promise<string>): ExtraRoute {
  return (req, res, body) => {
    if (req.method !== 'POST' || req.url !== '/control') return false;
    if (req.headers['x-work-loop-token'] !== token) {
      res.writeHead(403).end();
      return true;
    }
    // A call from inside a session ARIADNE runs (ctl or the MCP server started there) is refused whatever it asks, so
    // no job can answer its own or another job's cards.
    if (req.headers[JOB_SESSION_HEADER] !== undefined) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end(JOB_SESSION_REFUSED);
      return true;
    }
    const fromHeader = req.headers[FROM_HEADER];
    const from: Place = fromHeader === undefined ? 'laptop' : fromHeader === 'mcp' ? 'mcp' : 'chat';
    const tierHeader = req.headers[TIER_HEADER];
    const tier = (TIERS as readonly unknown[]).includes(tierHeader) ? (tierHeader as Tier) : undefined;
    if (tierHeader !== undefined && tier === undefined) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('refused: an unknown tier');
      return true;
    }
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    const say = (line: string): void => {
      if (!res.writableEnded && !res.destroyed) res.write(`${line}\n`);
    };
    void run(body.trim(), say, from, tier).then(
      (out) => res.end(out),
      (err: unknown) => res.end(`error: ${err instanceof Error ? err.message : String(err)}`),
    );
    return true;
  };
}
