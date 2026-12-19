// Options: the model and effort each Claude step runs on. ARIADNE passes them on every run, so no step takes the
// laptop's own Claude Code settings. Save asks claude about each model that changed, and saves nothing it refuses.

import { useEffect, useState } from 'react';
import { MODEL_DEFAULTS } from '../../core/models.js';
import { PAUSE_MAX, PAUSE_MIN, PAUSE_SETTING } from '../../core/pause.js';
import { API_EQUIVALENT } from '../../core/cost.js';
import { PROJECT_LIMIT_FIELDS as SIZE_FIELDS } from '../../core/size.js';
import {
  EFFORTS,
  MODEL_SUGGESTIONS,
  SIZE_DEFAULTS,
  SIZE_LABEL,
  THEME_CHOICES,
  type BudgetRow,
  type OptionsRow,
  type OptionsView,
  type SizeCell,
  type SizeRow,
  type ThemeChoice,
  budgetInputOf,
  budgetRowsOf,
  novaRowOf,
  optionsRowsOf,
  pauseInputOf,
  settingsOfRows,
  sizeInputOf,
  sizeRowsOf,
  themeOf,
} from '../options.js';
import { useApi } from './apiContext.js';

type SizeField = (typeof SIZE_FIELDS)[number];

export function Options({ view, back }: { view: OptionsView; back: () => void }) {
  const api = useApi();
  const [rows, setRows] = useState<OptionsRow[]>(view.rows);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [pause, setPause] = useState(String(view.pause.minutes));
  const [pauseSaid, setPauseSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [theme, setTheme] = useState<ThemeChoice>(themeOf(view));
  const [themeBusy, setThemeBusy] = useState(false);
  const [themeError, setThemeError] = useState<string | null>(null);
  // A save of the theme (or a hand edit of settings.json) redraws the choice from what is saved.
  useEffect(() => setTheme(themeOf(view)), [view.theme]);
  const [budgetRows, setBudgetRows] = useState<BudgetRow[]>(view.budget ? budgetRowsOf(view.budget) : []);
  const [budgetSaid, setBudgetSaid] = useState<{ ok: boolean; text: string } | null>(null);
  // A save of the budget (or a hand edit of settings.json) redraws the boxes from what is saved.
  const savedBudget = JSON.stringify(view.budget?.saved ?? null);
  useEffect(() => setBudgetRows(view.budget ? budgetRowsOf(view.budget) : []), [savedBudget]);
  const [sizeRows, setSizeRows] = useState<SizeRow[]>(view.sizeLimits ? sizeRowsOf(view.sizeLimits) : []);
  const [sizeSaid, setSizeSaid] = useState<{ ok: boolean; text: string } | null>(null);
  // A save of the size limits (or a hand edit of settings.json, or a new project) redraws the boxes from what is saved.
  const savedSizes = JSON.stringify([view.sizeLimits?.projects ?? [], view.sizeLimits?.saved ?? {}]);
  useEffect(() => setSizeRows(view.sizeLimits ? sizeRowsOf(view.sizeLimits) : []), [savedSizes]);
  // A save of the pause (or a hand edit of settings.json) redraws the box from what is in force.
  useEffect(() => setPause(String(view.pause.minutes)), [view.pause.minutes]);
  // A save (or a change to models.json) redraws the rows from what is saved.
  const saved = JSON.stringify(view.rows);
  useEffect(() => setRows(view.rows), [saved]);

  const edit = (step: OptionsRow['step'], change: Partial<Pick<OptionsRow, 'model' | 'effort'>>): void => {
    setSaid(null);
    setRefused(null);
    setRows((all) => all.map((r) => (r.step === step ? { ...r, ...change } : r)));
  };
  const save = async (): Promise<void> => {
    if (!api.saveModels) return;
    setBusy(true);
    setSaid(null);
    setRefused(null);
    const why = await api.saveModels(settingsOfRows(rows)).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    setBusy(false);
    if (why === null) {
      setSaid({ ok: true, text: 'Saved: the next step to start uses these.' });
      return;
    }
    setSaid({ ok: false, text: why });
    setRefused(/`([^`]+)`/.exec(why)?.[1] ?? null);
  };

  // Refused here, before anything is sent, when it isn't whole minutes from 5 to 120: nothing is saved.
  const savePause = async (): Promise<void> => {
    if (!api.savePause) return;
    const input = pauseInputOf(pause);
    if ('error' in input) {
      setPauseSaid({ ok: false, text: input.error });
      return;
    }
    const why = await api.savePause(input.minutes).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    setPauseSaid(why === null ? { ok: true, text: `Saved: the next prompt waits ${input.minutes} min.` } : { ok: false, text: why });
  };

  // Saves at once, no Save button; a refusal puts the choice back and says why.
  const chooseTheme = async (value: ThemeChoice): Promise<void> => {
    if (!api.saveTheme) return;
    const before = theme;
    setTheme(value);
    setThemeError(null);
    setThemeBusy(true);
    const why = await api.saveTheme(value).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    setThemeBusy(false);
    if (why !== null) {
      setTheme(before);
      setThemeError(why);
    }
  };

  // The NOVA address saves with its own Save; sign-in and sign-out act at once. The status line is the view's, so it follows the state.
  const novaView = view.nova ?? null;
  const [novaAddress, setNovaAddress] = useState(novaView?.address ?? '');
  const [novaSaid, setNovaSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [novaBusy, setNovaBusy] = useState(false);
  useEffect(() => setNovaAddress(novaView?.address ?? ''), [novaView?.address]);
  const nova = novaView ? novaRowOf(novaView) : { status: '', button: null };
  const asText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  const saveNova = async (): Promise<void> => {
    if (!api.novaSaveAddress) return;
    const why = await api.novaSaveAddress(novaAddress).catch(asText);
    setNovaSaid(why === null ? { ok: true, text: novaAddress.trim() === '' ? 'Saved: sync is off.' : 'Saved.' } : { ok: false, text: why });
  };
  const signInNova = async (): Promise<void> => {
    if (!api.novaSignIn) return;
    setNovaBusy(true);
    setNovaSaid({ ok: true, text: 'Finish signing in in your browser…' });
    const why = await api.novaSignIn().catch(asText);
    setNovaBusy(false);
    setNovaSaid(why === null ? { ok: true, text: 'Signed in.' } : { ok: false, text: why });
  };
  const signOutNova = async (): Promise<void> => {
    if (!api.novaSignOut) return;
    await api.novaSignOut().catch(asText);
    setNovaSaid({ ok: true, text: 'Signed out: the sign-in is deleted.' });
  };

  const editBudget = (key: BudgetRow['key'], change: Partial<Pick<BudgetRow, 'limit' | 'raiseBy'>>): void => {
    setBudgetSaid(null);
    setBudgetRows((all) => all.map((r) => (r.key === key ? { ...r, ...change } : r)));
  };
  // Refused here, before anything is sent, for a value that isn't a limit (a number above 0, rounds whole): nothing is saved.
  const saveBudget = async (reset: boolean): Promise<void> => {
    if (!api.saveBudget) return;
    const input = reset ? { budget: null } : budgetInputOf(budgetRows);
    if ('error' in input) {
      setBudgetSaid({ ok: false, text: input.error });
      return;
    }
    const why = await api.saveBudget(input.budget).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    setBudgetSaid(why === null ? { ok: true, text: reset || input.budget === null ? 'Removed: only a project’s, a repo’s or the history default apply.' : 'Saved: the next step to start is held to these.' } : { ok: false, text: why });
  };

  const editSize = (project: string, key: SizeField, change: Partial<SizeCell>): void => {
    setSizeSaid(null);
    setSizeRows((all) => all.map((r) => (r.project === project ? { ...r, [key]: { ...r[key], ...change } } : r)));
  };
  // Refused here, before anything is sent, for a value that isn't a whole number above 0: nothing is saved.
  const saveSize = async (reset: boolean): Promise<void> => {
    if (!api.saveSizeLimits) return;
    const input = reset ? { limits: {} } : sizeInputOf(sizeRows);
    if ('error' in input) {
      setSizeSaid({ ok: false, text: input.error });
      return;
    }
    const why = await api.saveSizeLimits(input.limits).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
    setSizeSaid(why === null ? { ok: true, text: reset ? 'Removed: every project uses its repo’s limits, or the defaults.' : 'Saved: the next step of those projects’ jobs is held to these.' } : { ok: false, text: why });
  };

  return (
    <main className="page options">
      <p>
        <button type="button" className="link" onClick={back}>
          ← Back
        </button>
      </p>
      <h1>Options</h1>
      <p className="muted">
        The model and effort each step runs on. ARIADNE passes them on every run, whatever your own Claude Code settings say. A job marked Hard runs
        build and fix on Opus, high; so does a step you Retry on Opus.
      </p>
      {view.error && <p className="error">{view.error}. The rows show the defaults: Save replaces the file.</p>}
      <datalist id="model-suggestions">
        {MODEL_SUGGESTIONS.map((m) => (
          <option key={m} value={m} />
        ))}
      </datalist>
      <table className="options-table">
        <thead>
          <tr>
            <th>Step</th>
            <th>Model</th>
            <th>Effort</th>
            <th>Default</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.step} className={refused !== null && r.model.trim() === refused ? 'refused' : ''}>
              <td>{r.name}</td>
              <td>
                <input
                  aria-label={`${r.name} model`}
                  list="model-suggestions"
                  value={r.model}
                  disabled={busy}
                  onChange={(e) => edit(r.step, { model: e.target.value })}
                />
              </td>
              <td>
                <select aria-label={`${r.name} effort`} value={r.effort} disabled={busy} onChange={(e) => edit(r.step, { effort: e.target.value as OptionsRow['effort'] })}>
                  {EFFORTS.map((e) => (
                    <option key={e} value={e}>
                      {e}
                    </option>
                  ))}
                </select>
              </td>
              <td className="muted">
                {MODEL_DEFAULTS[r.step].model}, {MODEL_DEFAULTS[r.step].effort}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="actions">
        <button type="button" className="primary" disabled={busy || !api.saveModels} onClick={() => void save()}>
          {busy ? 'Checking with claude…' : 'Save'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setSaid(null);
            setRefused(null);
            setRows(optionsRowsOf(null));
          }}
        >
          Reset to defaults
        </button>
      </div>
      {said && <p className={said.ok ? 'muted' : 'error'}>{said.text}</p>}
      <h2>Permission prompts</h2>
      <p className="muted">
        A step that asks for a permission waits for your answer, holding a slot and a running claude. After this long it is paused as a question, and
        you are warned 5 minutes before.
      </p>
      <div className="actions">
        <label>
          {PAUSE_SETTING} (minutes){' '}
          <input
            type="number"
            aria-label={`${PAUSE_SETTING} (minutes)`}
            min={PAUSE_MIN}
            max={PAUSE_MAX}
            step={1}
            value={pause}
            onChange={(e) => {
              setPauseSaid(null);
              setPause(e.target.value);
            }}
          />
        </label>
        <span className="muted">
          {PAUSE_MIN} to {PAUSE_MAX}
        </span>
        <button type="button" className="primary" disabled={!api.savePause} onClick={() => void savePause()}>
          Save
        </button>
      </div>
      {view.pause.note && <p className="error">{view.pause.note}</p>}
      {pauseSaid && <p className={pauseSaid.ok ? 'muted' : 'error'}>{pauseSaid.text}</p>}
      <h2>Theme</h2>
      <p className="muted">Light or dark for the window, or System to follow the Windows app theme. It applies as soon as you choose.</p>
      <div className="actions" role="radiogroup" aria-label="Theme">
        {THEME_CHOICES.map((c) => (
          <label key={c.value}>
            <input
              type="radio"
              name="theme"
              value={c.value}
              checked={theme === c.value}
              disabled={!api.saveTheme || themeBusy}
              onChange={() => void chooseTheme(c.value)}
            />{' '}
            {c.label}
          </label>
        ))}
      </div>
      {themeError && <p className="error">{themeError}</p>}
      {view.nova && (
        <section aria-labelledby="nova-h" className="nova">
          <h2 id="nova-h">NOVA</h2>
          <p className="muted">
            ARIADNE tells NOVA each job’s stage changes, its questions and what each run used, so the team board can show them. If NOVA is down it
            keeps them and sends them in order when it is back. Leave the address empty and nothing is sent.
          </p>
          <div className="actions">
            <label>
              NOVA address{' '}
              <input aria-label="NOVA address" placeholder="https://…" value={novaAddress} onChange={(e) => { setNovaSaid(null); setNovaAddress(e.target.value); }} />
            </label>
            <button type="button" className="primary" disabled={!api.novaSaveAddress} onClick={() => void saveNova()}>
              Save
            </button>
            {nova.button === 'sign-in' && (
              <button type="button" disabled={!api.novaSignIn || novaBusy} onClick={() => void signInNova()}>
                Sign in to NOVA
              </button>
            )}
            {nova.button === 'sign-out' && (
              <button type="button" disabled={!api.novaSignOut} onClick={() => void signOutNova()}>
                Sign out
              </button>
            )}
          </div>
          <p className="muted">{nova.status}</p>
          {novaSaid && <p className={novaSaid.ok ? 'muted' : 'error'}>{novaSaid.text}</p>}
        </section>
      )}
      {view.budget && (
        <section aria-labelledby="budgets-h" className="budgets">
          <h2 id="budgets-h">Budgets</h2>
          <p className="muted">
            A job that reaches a limit pauses before its next step and asks you: Continue raises that limit by the amount below, and the held step
            starts as it would have; Stop ends the job. A run is never cut short, so a limit passed during a step pauses the one after it. A project
            or a repo can set its own (in its file), which wins over these. {API_EQUIVALENT}.
          </p>
          <table className="options-table">
            <thead>
              <tr>
                <th>Limit</th>
                <th>Yours</th>
                <th>Continue raises it by</th>
                <th>History default</th>
              </tr>
            </thead>
            <tbody>
              {budgetRows.map((r) => (
                <tr key={r.key}>
                  <td>{r.label}</td>
                  <td>
                    <input
                      aria-label={`${r.label} limit`}
                      inputMode="decimal"
                      placeholder="no limit"
                      value={r.limit}
                      onChange={(e) => editBudget(r.key, { limit: e.target.value })}
                    />{' '}
                    <span className="muted">{r.unit}</span>
                  </td>
                  <td>
                    <input
                      aria-label={`${r.label} raise by`}
                      inputMode="decimal"
                      placeholder={String(r.builtInRaise)}
                      value={r.raiseBy}
                      onChange={(e) => editBudget(r.key, { raiseBy: e.target.value })}
                    />
                  </td>
                  <td className="muted">{r.defaultLine}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted">
            A history default is three times the median of your merged jobs, and only applies from {view.budget.defaults.needs} of them (you have{' '}
            {view.budget.defaults.merged}). Empty boxes use the default, or none.
          </p>
          <div className="actions">
            <button type="button" className="primary" disabled={!api.saveBudget} onClick={() => void saveBudget(false)}>
              Save budgets
            </button>
            <button type="button" disabled={!api.saveBudget} onClick={() => void saveBudget(true)}>
              Reset
            </button>
          </div>
          {view.budget.note && <p className="error">{view.budget.note}</p>}
          {budgetSaid && <p className={budgetSaid.ok ? 'muted' : 'error'}>{budgetSaid.text}</p>}
        </section>
      )}
      {view.sizeLimits && (
        <section aria-labelledby="size-limits-h" className="size-limits">
          <h2 id="size-limits-h">Size limits</h2>
          <p className="muted">
            ARIADNE stops a job that is past these and asks you (Too big for ARIADNE?). A box left empty uses the repo’s own <code>small</code> in
            repos.json, else the number shown; No limit never stops a job for that. A migration or schema file always asks, whatever is set here.
          </p>
          {sizeRows.length === 0 ? (
            <p className="muted">No projects yet.</p>
          ) : (
            <table className="options-table">
              <thead>
                <tr>
                  <th>Project</th>
                  {SIZE_FIELDS.map((f) => (
                    <th key={f}>{SIZE_LABEL[f]}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {sizeRows.map((r) => (
                  <tr key={r.project}>
                    <td>{r.project}</td>
                    {SIZE_FIELDS.map((f) => (
                      <td key={f}>
                        <input
                          aria-label={`${r.project} ${SIZE_LABEL[f]}`}
                          inputMode="numeric"
                          placeholder={String(SIZE_DEFAULTS[f])}
                          value={r[f].none ? '' : r[f].text}
                          disabled={r[f].none}
                          onChange={(e) => editSize(r.project, f, { text: e.target.value })}
                        />{' '}
                        <label className="muted">
                          <input
                            type="checkbox"
                            aria-label={`${r.project} ${SIZE_LABEL[f]}: no limit`}
                            checked={r[f].none}
                            onChange={(e) => editSize(r.project, f, { none: e.target.checked })}
                          />{' '}
                          No limit
                        </label>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="actions">
            <button type="button" className="primary" disabled={!api.saveSizeLimits || sizeRows.length === 0} onClick={() => void saveSize(false)}>
              Save size limits
            </button>
            <button type="button" disabled={!api.saveSizeLimits || sizeRows.length === 0} onClick={() => void saveSize(true)}>
              Reset
            </button>
          </div>
          {view.sizeLimits.notes.map((n) => (
            <p key={n} className="error">
              {n}
            </p>
          ))}
          {sizeSaid && <p className={sizeSaid.ok ? 'muted' : 'error'}>{sizeSaid.text}</p>}
        </section>
      )}
    </main>
  );
}
