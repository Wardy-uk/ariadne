// Options: the model and effort each Claude step runs on. ARIADNE passes them on every run, so no step takes the
// laptop's own Claude Code settings. Save asks claude about each model that changed, and saves nothing it refuses.

import { useEffect, useState } from 'react';
import { MODEL_DEFAULTS } from '../../core/models.js';
import { PAUSE_MAX, PAUSE_MIN, PAUSE_SETTING } from '../../core/pause.js';
import { API_EQUIVALENT } from '../../core/cost.js';
import { EFFORTS, MODEL_SUGGESTIONS, THEME_CHOICES, type BudgetRow, type OptionsRow, type OptionsView, type ThemeChoice, budgetInputOf, budgetRowsOf, optionsRowsOf, pauseInputOf, settingsOfRows, themeOf } from '../options.js';
import { useApi } from './apiContext.js';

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
    </main>
  );
}
