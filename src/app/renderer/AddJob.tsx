// Add a job, on the project screen: one panel with two tabs. By hand: a request, its repo, done when, the phase, a
// rating and the jobs it really depends on, saved as one planned job with the next free id at its band's end. From
// Jira: find work items (keys, the saved search Feedback for me, or a JQL), see each with its parent and links, tick
// the ones to add, read them in full (Read and check), see and edit each request and done when, then Add. A work item
// already in a project is greyed with where it is, and where that is this project it offers "Add as part N?" (one
// ticket split across repos). Nothing is saved before Add, and nothing here writes to Jira.

import { useEffect, useState } from 'react';
import { MOSCOW_LABEL, MOSCOW_ORDER, type Moscow, type ProjectView, keysToTick, moscowFromPriority } from '../../core/project.js';
import { type PlannedDraft, type WorkItemRow, linksLine, parentLine, plannedDraftOf } from '../../core/workitem.js';
import {
  EMPTY_HAND,
  FIND_LABEL,
  type FindMode,
  type HandFields,
  NEW_PHASE,
  type PhaseChoice,
  addLabel,
  dependOptions,
  firstPhase,
  handDraft,
  handReady,
  idsFor,
  missingDoneWhen,
  partOffer,
  phaseName,
  priorityLine,
  queryOf,
  rowHome,
  searchToKeep,
  willBe,
} from '../addJob.js';
import type { KnownRepo } from '../request.js';
import { useHostWindow } from './apiContext.js';

type Tab = 'hand' | 'jira';

export function AddJob({
  project,
  projects,
  repos,
  initialKeys,
  tickInitial = false,
  hold,
  close,
}: {
  project: ProjectView;
  /** Every project, so a work item already in one is greyed with where it is. */
  projects: ProjectView[];
  repos: KnownRepo[];
  /** A kept search's new matches: opens on From Jira with them listed, none ticked. */
  initialKeys: string[] | null;
  /** Up next's Add to project: the found rows not already in a project come ticked. */
  tickInitial?: boolean;
  /** Why Jira isn't read now (twg's account not confirmed on Setup), or null. */
  hold: string | null;
  close: () => void;
}) {
  const [tab, setTab] = useState<Tab>(initialKeys ? 'jira' : 'hand');
  return (
    <section aria-labelledby="add-job-h" className="panel add-job">
      <div className="add-job-head">
        <h2 id="add-job-h">Add a job</h2>
        <div className="box-tabs" role="tablist" aria-label="Add a job">
          {(['hand', 'jira'] as const).map((t) => (
            <button key={t} type="button" role="tab" aria-selected={t === tab} className={t === tab ? 'tab selected' : 'tab'} onClick={() => setTab(t)}>
              {t === 'hand' ? 'By hand' : 'From Jira'}
            </button>
          ))}
        </div>
        <span className="grow" />
        <button type="button" onClick={close}>
          Close
        </button>
      </div>
      {tab === 'hand' ? (
        <ByHand project={project} repos={repos} done={close} />
      ) : (
        <FromJira project={project} projects={projects} repos={repos} initialKeys={initialKeys} tickInitial={tickInitial} hold={hold} done={close} />
      )}
    </section>
  );
}

/** The phase for a job or a batch: the project's phases, or "New phase…" with its name. */
function PhaseField({ id, project, choice, set }: { id: string; project: ProjectView; choice: PhaseChoice; set: (c: PhaseChoice) => void }) {
  return (
    <>
      <label htmlFor={`${id}-phase`}>Phase</label>
      <span className="add-job-phase">
        <select id={`${id}-phase`} value={choice.phase} onChange={(e) => set({ ...choice, phase: e.target.value })}>
          {project.phases.map((p) => (
            <option key={p.name} value={p.name}>
              {p.name}
            </option>
          ))}
          <option value={NEW_PHASE}>New phase…</option>
        </select>
        {choice.phase === NEW_PHASE && (
          <input aria-label="New phase name" placeholder="Its name" value={choice.newPhase} onChange={(e) => set({ ...choice, newPhase: e.target.value })} />
        )}
      </span>
    </>
  );
}

function RepoField({ id, repos, value, set }: { id: string; repos: KnownRepo[]; value: string; set: (v: string) => void }) {
  return (
    <>
      <label htmlFor={`${id}-repo`}>Repo</label>
      <select id={`${id}-repo`} value={value} onChange={(e) => set(e.target.value)}>
        <option value="">Pick the repo…</option>
        {repos.map((r) => (
          <option key={r.path} value={r.name}>
            {r.name}
          </option>
        ))}
      </select>
    </>
  );
}

function RatingField({ id, value, set, label = 'Rating' }: { id: string; value: Moscow; set: (m: Moscow) => void; label?: string }) {
  return (
    <>
      <label htmlFor={`${id}-moscow`}>{label}</label>
      <select id={`${id}-moscow`} value={value} onChange={(e) => set(e.target.value as Moscow)}>
        {MOSCOW_ORDER.map((m) => (
          <option key={m} value={m}>
            {MOSCOW_LABEL[m]}
          </option>
        ))}
      </select>
    </>
  );
}

/** Depends on: a tick list of the project's planned jobs. Only a real need: the order of the plan is the bands'. */
function DependsField({ project, value, set }: { project: ProjectView; value: string[]; set: (ids: string[]) => void }) {
  const options = dependOptions(project);
  if (options.length === 0) return null;
  return (
    <details className="wide add-job-deps">
      <summary>Depends on{value.length > 0 ? `: ${value.join(', ')}` : ' (only what it really needs first)'}</summary>
      <ul className="tick-list">
        {options.map((o) => (
          <li key={o.id}>
            <label className="check">
              <input
                type="checkbox"
                checked={value.includes(o.id)}
                onChange={(e) => set(e.target.checked ? [...value, o.id] : value.filter((v) => v !== o.id))}
              />{' '}
              <span className="planned-id">{o.id}</span> {o.title}
            </label>
          </li>
        ))}
      </ul>
    </details>
  );
}

function ByHand({ project, repos, done }: { project: ProjectView; repos: KnownRepo[]; done: () => void }) {
  const window = useHostWindow();
  const [fields, setFields] = useState<HandFields>(EMPTY_HAND);
  const [choice, setChoice] = useState<PhaseChoice>(() => firstPhase(project));
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  const set = (f: Partial<HandFields>): void => setFields({ ...fields, ...f });
  const id = willBe(project, choice);

  const submit = async (): Promise<void> => {
    setBusy(true);
    setWhy(null);
    const said = await window.workLoop.projectAdd(project.name, phaseName(choice), [handDraft(fields)]);
    setBusy(false);
    if (said) {
      setWhy(said);
      return;
    }
    done();
  };

  return (
    <form
      className="start-row add-job-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label htmlFor="add-hand-request">Request</label>
      <textarea id="add-hand-request" rows={3} value={fields.request} onChange={(e) => set({ request: e.target.value })} placeholder="What the job should do" />
      <RepoField id="add-hand" repos={repos} value={fields.repo} set={(repo) => set({ repo })} />
      <label htmlFor="add-hand-done">Done when</label>
      <textarea id="add-hand-done" rows={2} value={fields.doneWhen} onChange={(e) => set({ doneWhen: e.target.value })} placeholder="What must be true for it to be done" />
      <PhaseField id="add-hand" project={project} choice={choice} set={setChoice} />
      <RatingField id="add-hand" value={fields.moscow} set={(moscow) => set({ moscow })} />
      <DependsField project={project} value={fields.dependsOn} set={(dependsOn) => set({ dependsOn })} />
      {id && <p className="muted wide">Will be {id}, at the end of its band.</p>}
      <button type="submit" className="primary" disabled={busy || !handReady(fields, choice)}>
        Add
      </button>
      {why && <p className="error wide">{why}</p>}
    </form>
  );
}

/** A ticked work item once read: its draft, which Nick can still edit before Add. */
interface Checked {
  key: string;
  draft: PlannedDraft;
}

function FromJira({
  project,
  projects,
  repos,
  initialKeys,
  tickInitial,
  hold,
  done,
}: {
  project: ProjectView;
  projects: ProjectView[];
  repos: KnownRepo[];
  initialKeys: string[] | null;
  tickInitial: boolean;
  hold: string | null;
  done: () => void;
}) {
  const window = useHostWindow();
  const [mode, setMode] = useState<FindMode>(initialKeys ? 'keys' : 'feedback');
  const [text, setText] = useState(initialKeys ? initialKeys.join(' ') : '');
  const [searchName, setSearchName] = useState('');
  const [rows, setRows] = useState<WorkItemRow[] | null>(null);
  const [ticked, setTicked] = useState<string[]>([]);
  const [ratings, setRatings] = useState<Record<string, Moscow>>({});
  const [repo, setRepo] = useState('');
  const [choice, setChoice] = useState<PhaseChoice>(() => firstPhase(project));
  const [deps, setDeps] = useState<string[]>([]);
  const [checked, setChecked] = useState<Checked[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState<string | null>(null);

  const find = async (m: FindMode, t: string, ticking = false): Promise<void> => {
    setBusy(true);
    setWhy(null);
    setChecked(null);
    setTicked([]);
    const found = await window.workLoop.workItemsFind(queryOf(m, t));
    setBusy(false);
    if ('why' in found) {
      setRows(null);
      setWhy(found.why);
      return;
    }
    setRows(found.rows);
    setRatings(Object.fromEntries(found.rows.map((r) => [r.key, moscowFromPriority(r.priority)])));
    // Opened by Up next's Add to project: the ticket comes ticked, unless a project already has it (then it is greyed).
    setTicked(keysToTick(found.rows.map((r) => r.key), projects, ticking));
  };

  // A kept search's new matches: listed at once, none ticked. Up next's Add to project: listed and ticked.
  useEffect(() => {
    if (initialKeys && initialKeys.length > 0 && hold === null) void find('keys', initialKeys.join(' '), tickInitial);
    // Once, when the panel opens on them.
  }, []);

  // Read and check: each ticked item read once in full, its request (summary, then description) shown to edit.
  const readTicked = async (): Promise<void> => {
    setBusy(true);
    setWhy(null);
    const read = await window.workLoop.workItemsRead(ticked);
    setBusy(false);
    if ('why' in read) {
      setWhy(read.why);
      return;
    }
    setChecked(
      read.items.map((item) => {
        const draft = plannedDraftOf(item, repo, deps);
        return { key: item.key, draft: { ...draft, moscow: ratings[item.key] ?? draft.moscow } };
      }),
    );
  };

  const edit = (key: string, change: Partial<PlannedDraft>): void =>
    setChecked((list) => (list ?? []).map((c) => (c.key === key ? { ...c, draft: { ...c.draft, ...change } } : c)));

  const add = async (): Promise<void> => {
    if (!checked) return;
    setBusy(true);
    setWhy(null);
    // A ticked work item the project already holds can only have been ticked as a further part.
    const drafts = checked.map((c) => ({
      ...c.draft,
      repo,
      dependsOn: deps,
      ...(partOffer({ key: c.key }, projects, project.name) !== null ? { part: true } : {}),
    }));
    const said = await window.workLoop.projectAdd(project.name, phaseName(choice), drafts);
    setBusy(false);
    if (said) {
      setWhy(said);
      return;
    }
    done();
  };

  const keep = searchToKeep(mode, text, searchName);
  const keepSearch = async (search: typeof keep): Promise<void> => {
    setWhy(null);
    const said = await window.workLoop.projectSetSearch(project.name, search);
    if (said) setWhy(said);
  };

  if (hold !== null) {
    return (
      <div className="start-row">
        <p className="ask wide" role="note">
          {hold}
        </p>
      </div>
    );
  }

  const drafts = checked?.map((c) => c.draft) ?? [];
  const missing = missingDoneWhen(drafts);
  const ids = idsFor(project, choice, checked?.length ?? ticked.length);

  return (
    <div className="start-row add-job-form">
      <span className="wide find-by" role="radiogroup" aria-label="Find by">
        {(['keys', 'feedback', 'jql'] as const).map((m) => (
          <label key={m} className="check">
            <input type="radio" name="find-by" checked={mode === m} onChange={() => setMode(m)} /> {FIND_LABEL[m]}
          </label>
        ))}
      </span>
      {mode === 'keys' && (
        <input className="wide" aria-label="Work item keys" placeholder="ND-123, ND-124" value={text} onChange={(e) => setText(e.target.value)} />
      )}
      {mode === 'jql' && (
        <textarea className="wide" aria-label="JQL" rows={2} placeholder='project = ND AND labels = "something"' value={text} onChange={(e) => setText(e.target.value)} />
      )}
      <button type="button" className="primary" disabled={busy || (mode !== 'feedback' && !text.trim())} onClick={() => void find(mode, text)}>
        Find
      </button>
      <span className="wide keep-search">
        {project.search ? (
          <>
            <span className="muted">Kept for this project: {project.search.name}.</span>{' '}
            <button type="button" className="link" onClick={() => void keepSearch(null)}>
              Stop keeping it
            </button>
          </>
        ) : keep ? (
          <>
            {mode === 'jql' && <input aria-label="Search name" placeholder="Name it" value={searchName} onChange={(e) => setSearchName(e.target.value)} />}
            <button type="button" className="link" onClick={() => void keepSearch(keep)}>
              Keep this search for the project
            </button>
          </>
        ) : null}
      </span>

      {rows !== null && rows.length === 0 && <p className="muted wide">Nothing found.</p>}
      {rows !== null && rows.length > 0 && (
        <ul className="work-items wide">
          {rows.map((row) => {
            const home = rowHome(row, projects);
            // Already a job of THIS project: it can be added again as a further part of the same ticket.
            const offer = partOffer(row, projects, project.name);
            const parent = parentLine(row);
            const links = linksLine(row);
            const rating = ratings[row.key] ?? moscowFromPriority(row.priority);
            return (
              <li key={row.key} className={home ? 'work-item in-project' : 'work-item'}>
                <label className="check">
                  {!home && (
                    <input
                      type="checkbox"
                      checked={ticked.includes(row.key)}
                      disabled={checked !== null}
                      onChange={(e) => setTicked(e.target.checked ? [...ticked, row.key] : ticked.filter((k) => k !== row.key))}
                    />
                  )}{' '}
                  <strong>{row.key}</strong> {row.summary}
                </label>
                <span className="muted small">
                  {row.status} · {priorityLine(row, rating)}
                </span>
                {home && <span className="badge">{home}</span>}
                {offer && (
                  <label className="check small">
                    <input
                      type="checkbox"
                      aria-label={`${offer.label} (the first part is ${offer.firstPart})`}
                      checked={ticked.includes(row.key)}
                      disabled={checked !== null}
                      onChange={(e) => setTicked(e.target.checked ? [...ticked, row.key] : ticked.filter((k) => k !== row.key))}
                    />{' '}
                    {offer.label} <span className="muted">The first part is {offer.firstPart}.</span>
                  </label>
                )}
                {parent && <span className="muted small">{parent}</span>}
                {links && <span className="muted small">{links}</span>}
                {ticked.includes(row.key) && checked === null && (
                  <span className="small">
                    <RatingField id={`add-${row.key}`} label="Rating" value={rating} set={(m) => setRatings({ ...ratings, [row.key]: m })} />
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {ticked.length > 0 && (
        <>
          <RepoField id="add-jira" repos={repos} value={repo} set={setRepo} />
          <PhaseField id="add-jira" project={project} choice={choice} set={setChoice} />
          <DependsField project={project} value={deps} set={setDeps} />
        </>
      )}

      {checked !== null && (
        <ol className="checked-items wide">
          {checked.map((c, i) => (
            <li key={c.key} className="checked-item">
              <p>
                <strong>{c.key}</strong> {ids[i] ? <span className="muted">will be {ids[i]}</span> : null}
              </p>
              <label htmlFor={`req-${c.key}`}>Request (from the work item: check it, it becomes the job's instructions)</label>
              <textarea id={`req-${c.key}`} rows={5} value={c.draft.request} onChange={(e) => edit(c.key, { request: e.target.value })} />
              <label htmlFor={`done-${c.key}`}>Done when{c.draft.doneWhen.trim() ? '' : ': it has no acceptance criteria, so write one'}</label>
              <textarea id={`done-${c.key}`} rows={2} value={c.draft.doneWhen} onChange={(e) => edit(c.key, { doneWhen: e.target.value })} />
              <RatingField id={`done-${c.key}`} value={c.draft.moscow} set={(moscow) => edit(c.key, { moscow })} />
            </li>
          ))}
        </ol>
      )}

      {ticked.length > 0 && checked === null && (
        <button type="button" className="primary" disabled={busy || !repo || !phaseName(choice)} onClick={() => void readTicked()}>
          Read and check {ticked.length}
        </button>
      )}
      {checked !== null && (
        <>
          <button type="button" className="primary" disabled={busy || missing.length > 0 || !repo || !phaseName(choice)} onClick={() => void add()}>
            {addLabel(checked.length)}
          </button>
          <button type="button" disabled={busy} onClick={() => setChecked(null)}>
            Back to the list
          </button>
          {missing.length > 0 && <p className="muted wide">Write what done looks like for {missing.join(', ')} first.</p>}
        </>
      )}
      {why && <p className="error wide">{why}</p>}
    </div>
  );
}
