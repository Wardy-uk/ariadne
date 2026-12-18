// Mirrors (docs/mirrors.md): other git remotes that receive what a repo's PR remote receives. Two pieces. `RepoMirrors` is the
// list of repos at the foot of the box's Add a repo tab: each shows its mirrors, with Remove, and a select of the checkout's
// other remotes with Add. `MirrorOffer` is what Add a repo says once it has added a checkout with more than one remote: a
// checkbox per other remote, "also keep a copy in <remote>". Both only call `setRepoMirrors`, which writes the repo's
// `mirrors` key and nothing else. The views are plain functions with no hooks, so a test can draw them and press their buttons.

import { useEffect, useState } from 'react';
import { budgetWords } from '../../core/budget.js';
import type { RepoMirrorsRow } from '../api.js';
import { useApi } from './apiContext.js';

/** The remotes of a row a mirror can still be chosen from: the checkout's other remotes that aren't mirrors yet. */
export function addableOf(row: Pick<RepoMirrorsRow, 'mirrors' | 'otherRemotes'>): string[] {
  return row.otherRemotes.filter((r) => !row.mirrors.includes(r));
}

/** A repo with nothing to set (no mirrors, and no other remote to choose) is left out of the list. */
export function hasMirrorSettings(row: RepoMirrorsRow): boolean {
  return row.mirrors.length > 0 || row.otherRemotes.length > 0 || row.error !== null || row.budget !== undefined;
}

/** One repo's Mirrors block. `chosen` is the select's remote (the first addable one when blank). */
export function MirrorRow({
  row,
  chosen,
  onChoose,
  onAdd,
  onRemove,
  busy,
}: {
  row: RepoMirrorsRow;
  chosen: string;
  onChoose: (remote: string) => void;
  onAdd: (remote: string) => void;
  onRemove: (remote: string) => void;
  busy: boolean;
}) {
  const addable = addableOf(row);
  const pick = addable.includes(chosen) ? chosen : (addable[0] ?? '');
  return (
    <div className="mirror-row">
      <p>
        <strong>{row.name}</strong> <span className="muted small">PRs and branches go to {row.prRemote}</span>
      </p>
      {row.error && <p className="error">{row.error}</p>}
      {row.budget && (
        <p className="muted small">
          Budget (set in repos.json): {budgetWords(row.budget)}
        </p>
      )}
      {row.mirrors.length === 0 ? (
        <p className="muted small">No mirrors: nothing is copied to another remote.</p>
      ) : (
        <ul className="mirrors">
          {row.mirrors.map((m) => (
            <li key={m}>
              <span>Mirror: {m}</span>{' '}
              <button type="button" className="link small" disabled={busy} onClick={() => onRemove(m)}>
                Remove {m}
              </button>
            </li>
          ))}
        </ul>
      )}
      {addable.length > 0 && (
        <div className="row">
          <label className="field">
            <span>Also keep a copy in</span>
            <select value={pick} onChange={(e) => onChoose(e.target.value)}>
              {addable.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          <button type="button" disabled={busy || pick === ''} onClick={() => onAdd(pick)}>
            Add mirror
          </button>
        </div>
      )}
    </div>
  );
}

/** The repos' Mirrors, for the foot of the Add a repo tab. `initial` is a test's, to draw rows without a read. */
export function RepoMirrors({ initial = null }: { initial?: RepoMirrorsRow[] | null }) {
  const api = useApi();
  const [rows, setRows] = useState<RepoMirrorsRow[] | null>(initial);
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);

  const load = async (): Promise<void> => {
    setRows((await api.repoMirrors?.()) ?? null);
  };
  useEffect(() => {
    if (initial === null) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!api.repoMirrors || !api.setRepoMirrors || rows === null) return null;
  const shown = rows.filter(hasMirrorSettings);
  if (shown.length === 0) return null;

  const save = async (row: RepoMirrorsRow, mirrors: string[]): Promise<void> => {
    setBusy(true);
    setSaid(null);
    const why = (await api.setRepoMirrors?.(row.path, mirrors)) ?? null;
    setBusy(false);
    if (why) setSaid(why);
    else await load();
  };
  return (
    <div className="mirrors-list wide">
      <h3>Mirrors</h3>
      <p className="muted small">A mirror is another remote that gets each job's branch and the merged trunk, as a plain fast-forward push. Nothing is forced or deleted.</p>
      {shown.map((row) => (
        <MirrorRow
          key={row.path}
          row={row}
          chosen={chosen[row.path] ?? ''}
          onChoose={(remote) => setChosen({ ...chosen, [row.path]: remote })}
          onAdd={(remote) => void save(row, [...row.mirrors, remote])}
          onRemove={(remote) => void save(row, row.mirrors.filter((m) => m !== remote))}
          busy={busy}
        />
      ))}
      {said && <p className="error">{said}</p>}
    </div>
  );
}

/**
 * What Add a repo offers once it has added a checkout with other remotes: "also keep a copy in <remote>", a checkbox each.
 * Ticking one saves the repo's mirrors at once (`ticked` is what is saved now); unticking removes it.
 */
export function MirrorOfferView({
  remotes,
  ticked,
  onToggle,
  busy,
  said,
}: {
  remotes: string[];
  ticked: string[];
  onToggle: (remote: string, on: boolean) => void;
  busy: boolean;
  said: string | null;
}) {
  return (
    <div className="mirror-offer wide">
      {remotes.map((r) => (
        <label key={r} className="check">
          <input type="checkbox" checked={ticked.includes(r)} disabled={busy} onChange={(e) => onToggle(r, e.target.checked)} />
          <span>also keep a copy in {r}</span>
        </label>
      ))}
      {said && <p className={said === 'Saved.' ? 'muted small' : 'error'}>{said}</p>}
    </div>
  );
}

export function MirrorOffer({ path, remotes }: { path: string; remotes: string[] }) {
  const api = useApi();
  const [ticked, setTicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  if (!api.setRepoMirrors || remotes.length === 0) return null;
  const toggle = async (remote: string, on: boolean): Promise<void> => {
    const next = on ? [...ticked, remote] : ticked.filter((r) => r !== remote);
    setBusy(true);
    const why = (await api.setRepoMirrors?.(path, next)) ?? null;
    setBusy(false);
    if (why) setSaid(why);
    else {
      setTicked(next);
      setSaid('Saved.');
    }
  };
  return <MirrorOfferView remotes={remotes} ticked={ticked} onToggle={(r, on) => void toggle(r, on)} busy={busy} said={said} />;
}
