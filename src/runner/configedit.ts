// Reading and changing repos.json and feedback.json from ctl or the MCP server (`config`, `repo-set`, `feedback-set`).
// A read leaves out every field named like a key and masks the rest. A change is ONE field of one entry, checked by the
// same rules the app reads the file with, the old file copied to <data>/backups/ first, then written through a temporary
// file and a rename. Nothing else in the file changes; a refused change writes nothing.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dropKeyLike, isKeyLike, maskDeep } from '../core/chat.js';
import { FEEDBACK_FILE, defaultFeedbackSettings, parseFeedbackSettings } from '../core/feedback.js';
import { limitsOf } from '../core/size.js';
import { backupFile, backupsDir } from './backup.js';
import type { Exec } from './exec.js';
import { COMMAND_KINDS, type RepoConfig, budgetOf, deployModeOf, mirrorsOf, prRemoteOf, recipeOf, remotesOf, repoKey, repoNameOf } from './repos.js';

export type ConfigFile = 'repos' | 'feedback';

const fileOf = (dataDir: string, which: ConfigFile): string => join(dataDir, which === 'repos' ? 'repos.json' : FEEDBACK_FILE);

/** repos.json or feedback.json as text, key-like fields left out and every string masked; says so when there is none. */
export function readConfig(dataDir: string, which: ConfigFile): string {
  const file = fileOf(dataDir, which);
  if (!existsSync(file)) return which === 'repos' ? 'there is no repos.json: add a repo first' : 'there is no feedback.json: the built-in settings apply';
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return `${which === 'repos' ? 'repos.json' : FEEDBACK_FILE} doesn't parse: ${err instanceof Error ? err.message : String(err)}`;
  }
  return JSON.stringify(maskDeep(dropKeyLike(raw)), null, 2);
}

/** The fields of a repo's entry that may be set this way: every one the app reads (repos.ts `RepoConfig`). */
export const REPO_FIELDS = [
  'name', 'trunk', 'setup', 'commands', 'protectTrunk', 'askOnStartup', 'products', 'deploy', 'deployAfterMerge',
  'prRemote', 'mirrors', 'small', 'neverSmall', 'budget',
] as const;

const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);

/** Why `field` can't be `value` in this entry, by the rules the app reads it with, or null. */
function repoFieldProblem(field: string, entry: RepoConfig, name: string): string | null {
  const v = (entry as Record<string, unknown>)[field];
  if (v === undefined) return null;
  try {
    switch (field) {
      case 'name':
      case 'trunk':
      case 'setup':
        return isText(v) ? null : `"${field}" should be text`;
      case 'protectTrunk':
      case 'askOnStartup':
        return typeof v === 'boolean' ? null : `"${field}" is true or false`;
      case 'products':
        return isTextList(v) ? null : '"products" should be a list of product names';
      case 'commands': {
        if (typeof v !== 'object' || v === null || Array.isArray(v)) return '"commands" should be { "test": "…", … }';
        const bad = Object.entries(v).find(([k, c]) => !(COMMAND_KINDS as readonly string[]).includes(k) || !isText(c));
        return bad ? `"commands" takes ${COMMAND_KINDS.join(', ')}, each as text (not "${bad[0]}")` : null;
      }
      case 'deploy':
        recipeOf(entry);
        return null;
      case 'deployAfterMerge':
        deployModeOf(entry);
        return null;
      case 'prRemote':
        prRemoteOf(entry);
        return null;
      case 'mirrors':
        mirrorsOf(entry);
        return null;
      case 'small':
      case 'neverSmall': {
        const limits = limitsOf(entry);
        return 'error' in limits ? limits.error : null;
      }
      case 'budget': {
        const own = budgetOf(entry, name);
        return 'error' in own ? own.error : null;
      }
      default:
        return `"${field}" isn't a repo setting ARIADNE reads (${REPO_FIELDS.join(', ')})`;
    }
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Sets one field of one repo's entry (`repo` is its name, as the box knows it, or its path), or removes it with null.
 * Checked first by the rules the app reads it with, and against the other entries (a name another repo has) and the
 * checkout (a mirror that isn't one of its remotes, as the Mirrors list checks); a key-like field is refused. Returns
 * why not, or null once written with a backup.
 */
export async function setRepoField(exec: Exec, dataDir: string, repo: string, field: string, value: unknown): Promise<string | null> {
  if (isKeyLike(field)) return `repos.json holds no keys or secrets: "${field}" is refused`;
  if (!(REPO_FIELDS as readonly string[]).includes(field)) return `"${field}" isn't a repo setting ARIADNE reads (${REPO_FIELDS.join(', ')})`;
  const file = fileOf(dataDir, 'repos');
  if (!existsSync(file)) return 'there is no repos.json: add a repo first';
  let all: Record<string, RepoConfig>;
  try {
    all = JSON.parse(readFileSync(file, 'utf8')) as Record<string, RepoConfig>;
  } catch (err) {
    return `repos.json doesn't parse (${err instanceof Error ? err.message : String(err)}): fix it first`;
  }
  const want = repo.trim().toLowerCase();
  const keys = Object.keys(all);
  const key = keys.find((p) => repoNameOf(p, all[p] ?? {}).toLowerCase() === want) ?? keys.find((p) => repoKey(p) === repoKey(repo));
  if (key === undefined) return `no repo called ${repo} in repos.json`;
  const entry: Record<string, unknown> = { ...all[key] };
  if (value === null || value === undefined) delete entry[field];
  else entry[field] = value;
  const name = repoNameOf(key, entry as RepoConfig);
  const problem = repoFieldProblem(field, entry as RepoConfig, name);
  if (problem !== null) return problem;
  if (field === 'name' && keys.some((p) => p !== key && repoNameOf(p, all[p] ?? {}).toLowerCase() === name.toLowerCase())) {
    return `another repo is already called ${name}`;
  }
  if (field === 'mirrors' && Array.isArray(entry.mirrors)) {
    const have = await remotesOf(exec, key);
    const missing = (entry.mirrors as string[]).find((m) => !have.includes(m));
    if (missing !== undefined) return `the checkout at ${key} has no remote called "${missing}" (it has ${have.join(', ') || 'none'})`;
  }
  writeChecked(dataDir, file, 'repos', { ...all, [key]: entry });
  return null;
}

export const FEEDBACK_FIELDS = ['space', 'owner', 'issueType', 'bugIssueType', 'fields'] as const;

/**
 * Sets one top-level field of feedback.json (`space`, `owner`, `issueType`, `bugIssueType`, `fields`), or removes it
 * with null. With no file yet, the built-in settings are the starting point, as feedback.json replaces them whole. The
 * result must pass `parseFeedbackSettings` (which also refuses any key-like field). Returns why not, or null once written.
 */
export function setFeedbackField(dataDir: string, field: string, value: unknown): string | null {
  if (!(FEEDBACK_FIELDS as readonly string[]).includes(field)) return `"${field}" isn't a feedback.json setting (${FEEDBACK_FIELDS.join(', ')})`;
  const file = fileOf(dataDir, 'feedback');
  let raw: Record<string, unknown>;
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return `${FEEDBACK_FILE} must be an object: fix it first`;
      raw = { ...(parsed as Record<string, unknown>) };
    } catch (err) {
      return `${FEEDBACK_FILE} doesn't parse (${err instanceof Error ? err.message : String(err)}): fix it first`;
    }
  } else {
    raw = { ...defaultFeedbackSettings() } as Record<string, unknown>;
  }
  if (value === null || value === undefined) delete raw[field];
  else raw[field] = value;
  const checked = parseFeedbackSettings(raw);
  if (typeof checked === 'string') return checked;
  writeChecked(dataDir, file, 'feedback', raw);
  return null;
}

function writeChecked(dataDir: string, file: string, kind: ConfigFile, body: unknown): void {
  backupFile(file, backupsDir(dataDir, kind));
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(body, null, 2)}\n`);
  renameSync(temp, file);
}
