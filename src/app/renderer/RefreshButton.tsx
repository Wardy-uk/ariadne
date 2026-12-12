// The header's Refresh: rereads the jobs, repos.json and the projects. Up next's Jira read keeps its own link.

export function RefreshButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      disabled={busy}
      title="Read the jobs, repos.json and projects again (Up next's Jira read has its own refresh)"
      onClick={onClick}
    >
      {busy ? 'Refreshing…' : 'Refresh'}
    </button>
  );
}
