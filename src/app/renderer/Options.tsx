// Options: the model and effort each Claude step runs on. ARIADNE passes them on every run, so no step takes the
// laptop's own Claude Code settings. Save asks claude about each model that changed, and saves nothing it refuses.

import { useEffect, useState } from 'react';
import { MODEL_DEFAULTS } from '../../core/models.js';
import { EFFORTS, MODEL_SUGGESTIONS, type OptionsRow, type OptionsView, optionsRowsOf, settingsOfRows } from '../options.js';
import { useApi } from './apiContext.js';

export function Options({ view, back }: { view: OptionsView; back: () => void }) {
  const api = useApi();
  const [rows, setRows] = useState<OptionsRow[]>(view.rows);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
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
    </main>
  );
}
