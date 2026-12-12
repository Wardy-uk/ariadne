// "New repo…" in the box's Repo list: the four things the app needs to make a repo for brand-new work. The box's text
// is the repo's purpose (its AGENTS.md). The app makes the repo locally, then asks on a card before anything remote.

import { GITHUB_OWNERS, type NewRepoSpec, type RepoKind, type Starter } from '../../core/job.js';

const ADO = 'azure-devops';

export interface NewRepoDraft {
  name: string;
  /** One of GITHUB_OWNERS, or ADO for an Azure DevOps project. */
  where: string;
  /** organisation/project, when `where` is ADO. */
  adoProject: string;
  repoKind: RepoKind | '';
  starter: Starter | '';
}

export const EMPTY_DRAFT: NewRepoDraft = { name: '', where: '', adoProject: '', repoKind: '', starter: '' };

/** The spec once all four are answered, or null. The app checks it again before it makes anything. */
export function specOf(d: NewRepoDraft): NewRepoSpec | null {
  if (!d.name.trim() || d.repoKind === '' || d.starter === '') return null;
  if (d.where === ADO) {
    return d.adoProject.includes('/') ? { name: d.name.trim(), host: 'azure-devops', owner: d.adoProject.trim(), repoKind: d.repoKind, starter: d.starter } : null;
  }
  if (!(GITHUB_OWNERS as readonly string[]).includes(d.where)) return null;
  return { name: d.name.trim(), host: 'github', owner: d.where, repoKind: d.repoKind, starter: d.starter };
}

export function NewRepoFields({ draft, set }: { draft: NewRepoDraft; set: (d: NewRepoDraft) => void }) {
  const change = (part: Partial<NewRepoDraft>): void => set({ ...draft, ...part });
  return (
    <div className="wide row new-repo">
      <label className="field">
        <span>Name</span>
        <input value={draft.name} onChange={(e) => change({ name: e.target.value })} placeholder="my-new-thing" />
      </label>
      <label className="field">
        <span>Where it lives</span>
        <select value={draft.where} onChange={(e) => change({ where: e.target.value })}>
          <option value="">Choose</option>
          {GITHUB_OWNERS.map((o) => (
            <option key={o} value={o}>
              {o} (GitHub)
            </option>
          ))}
          <option value={ADO}>Azure DevOps project</option>
        </select>
      </label>
      {draft.where === ADO && (
        <label className="field">
          <span>Organisation/project</span>
          <input value={draft.adoProject} onChange={(e) => change({ adoProject: e.target.value })} placeholder="organisation/project" />
        </label>
      )}
      <label className="field">
        <span>Business repo or personal?</span>
        <select value={draft.repoKind} onChange={(e) => change({ repoKind: e.target.value as RepoKind | '' })}>
          <option value="">Choose</option>
          <option value="business">Business</option>
          <option value="personal">Personal</option>
        </select>
      </label>
      <label className="field">
        <span>Starting point</span>
        <select value={draft.starter} onChange={(e) => change({ starter: e.target.value as Starter | '' })}>
          <option value="">Choose</option>
          <option value="empty">Empty</option>
          <option value="node">Node/TypeScript</option>
        </select>
      </label>
    </div>
  );
}
