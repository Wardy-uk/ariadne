// Options' model and effort per step, kept in <data>/models.json: read fresh for every run, written only by Save once
// claude has accepted every model that changed (src/core/models.ts has the rules).

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MODEL_DEFAULTS, MODEL_STEPS, type ModelSettings, type ModelStep, parseModelSettings } from '../core/models.js';
import type { ModelCheck } from './claude.js';

export const MODELS_FILE = 'models.json';

export function modelsPath(dataDir: string): string {
  return join(dataDir, MODELS_FILE);
}

/** The settings, the defaults when there is no file, or why the file is refused. Never throws. */
export function readModelSettings(dataDir: string): ModelSettings | { error: string } {
  const file = modelsPath(dataDir);
  if (!existsSync(file)) return { ...MODEL_DEFAULTS };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch (err) {
    return { error: `models.json doesn't read: ${err instanceof Error ? err.message : String(err)}` };
  }
  const parsed = parseModelSettings(raw);
  return typeof parsed === 'string' ? { error: parsed } : parsed;
}

/** Writes every step's row, through a temporary file and a rename, so a reader never sees half a file. */
export function writeModelSettings(dataDir: string, settings: ModelSettings): void {
  mkdirSync(dataDir, { recursive: true });
  const rows = Object.fromEntries(MODEL_STEPS.map((s) => [s, { model: settings[s].model, effort: settings[s].effort }]));
  const tmp = join(dataDir, `.${MODELS_FILE}.${randomBytes(4).toString('hex')}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(rows, null, 2)}\n`);
  try {
    renameSync(tmp, modelsPath(dataDir));
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** The runner's default `stepModels` port: models.json, read fresh each time; a refused file throws its why. */
export function modelSettingsFile(dataDir: string): () => ModelSettings {
  return () => {
    const read = readModelSettings(dataDir);
    if ('error' in read) throw new Error(`${read.error}: fix it in Options`);
    return read;
  };
}

/** The models that differ between two settings, each once, in step order. */
export function changedModels(saved: ModelSettings, edited: ModelSettings): string[] {
  const changed: string[] = [];
  for (const step of MODEL_STEPS) {
    const model = edited[step].model;
    if (model !== saved[step].model && !changed.includes(model)) changed.push(model);
  }
  return changed;
}

/** "claude doesn't accept the model `sonet` (review): nothing was saved". */
export function refusalLine(model: string, steps: ModelStep[], why: string): string {
  return `claude doesn't accept the model \`${model}\` (${steps.join(', ')}): nothing was saved. ${why}`.trim();
}

export type SaveResult = { ok: true; settings: ModelSettings } | { ok: false; error: string; model?: string };

/**
 * Options' Save: checks the edit, then asks claude about each model that changed from the saved settings (one at a
 * time; `accepted` remembers names already accepted this run, so none is asked twice), and writes only when every one
 * is accepted. A refused model, or one that couldn't be checked, writes nothing and says which.
 */
export async function saveModelSettings(
  dataDir: string,
  edited: unknown,
  check: (model: string) => Promise<ModelCheck>,
  accepted: Set<string>,
): Promise<SaveResult> {
  const parsed = parseModelSettings(edited);
  if (typeof parsed === 'string') return { ok: false, error: parsed };
  const current = readModelSettings(dataDir);
  // A file that doesn't read is replaced, so every model in the edit is checked.
  const saved: ModelSettings = 'error' in current ? Object.fromEntries(MODEL_STEPS.map((s) => [s, { model: '', effort: 'low' }])) as ModelSettings : current;
  for (const model of changedModels(saved, parsed)) {
    if (accepted.has(model)) continue;
    const steps = MODEL_STEPS.filter((s) => parsed[s].model === model);
    const r = await check(model);
    if (!r.ok) {
      return r.refused
        ? { ok: false, model, error: refusalLine(model, steps, r.why) }
        : { ok: false, model, error: `couldn't check the model \`${model}\` (${steps.join(', ')}) with claude: nothing was saved. ${r.why}`.trim() };
    }
    accepted.add(model);
  }
  writeModelSettings(dataDir, parsed);
  return { ok: true, settings: parsed };
}
