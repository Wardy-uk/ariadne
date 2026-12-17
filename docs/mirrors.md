# Mirrors

A **mirror** is another git remote that gets a copy of what a repo's PR remote gets. Use one when a repo lives in two places: for example the company's TFS (where PRs go and where it is deployed from) and a copy on GitHub. Without a mirror, the copy lags until someone pushes to it by hand.

A mirror is a setting on the repo, in `repos.json`. It is not git config, so it works on any machine that has the setting, and nothing about it lives only in one checkout.

## Setting one

In `repos.json`, on the repo's entry, `mirrors` is a list of git remote names. The checkout must have each remote already (`git remote -v`).

```json
{
  "C:/path/to/repo": {
    "name": "repo",
    "prRemote": "azdo",
    "mirrors": ["github"]
  }
}
```

- `prRemote` is the remote PRs go to. The mirrors are the others.
- A mirror must be a plain remote name (letters, digits, `.`, `_`, `-`; not starting with a dot or a dash), must not be the PR remote, and must not be listed twice. A `mirrors` that doesn't read stops the step that needs it (naming `mirrors`), before anything is pushed.
- Missing or `[]` means no mirrors. Nothing changes for a repo that doesn't set it: it makes the same git calls it always did.

In the window, the foot of the **Add a repo** tab lists each repo that has mirrors or a second remote. Each shows its mirrors with **Remove**, and a select of the checkout's other remotes with **Add mirror**. Both write only that repo's `mirrors` key in `repos.json` (through a temporary file and a rename); every other key and every other repo stays as it was. **Add a repo** also offers "also keep a copy in <remote>" for a checkout that has more than one remote, once it has added it.

## What happens

**A job's branch.** Wherever ARIADNE pushes a job's branch to the PR remote (opening the PR, and Bring up to date), it then pushes the same branch to each mirror: `git push <mirror> refs/heads/work-loop/<job>:refs/heads/work-loop/<job>`. Each remote's result is its own. The PR remote goes first; if its push fails, the step fails as it always did and no mirror is tried.

**The trunk after a merge.** When ARIADNE sees the job's PR merged on the PR remote (the PR watch, **It is merged**, or ARIADNE's own Merge), it fetches the PR remote's trunk and, for each mirror, the mirror's trunk (into the checkout's own remote-tracking ref for that mirror, a local copy only, never FETCH_HEAD, which any other fetch in the checkout rewrites). If the mirror's trunk is behind the PR remote's (an ancestor of it), it pushes the PR remote's trunk commit onto the mirror's trunk: `git push <mirror> <sha>:refs/heads/<trunk>`. A mirror already at that commit, or beyond it, gets nothing.

Git's own login is used, with its prompts off, as for every other push. ARIADNE stores no token for a mirror.

## When a mirror is down

The PR is what matters, so a mirror never stops a job.

- **A push fails** (the host is down, the login lapsed, the branch is protected): the job carries on, and a card appears on it and in Waiting on you: **Mirror to github failed: <git's first line>**, with **Retry** and **Dismiss**. Retry pushes to that one mirror again; on success the card goes, on failure it stays with the new reason. Dismiss takes the card away and pushes nothing. Fix the cause (a login, the host) and press Retry.
- **The trunk can't be pushed:** the same card, for the trunk.
- **A mirror's trunk has diverged** (it has commits the PR remote's trunk doesn't, so a push would not be a fast-forward): nothing is pushed. The card says **Mirror github's trunk has diverged: nothing was pushed**, with **Dismiss** only. There is no Retry: bring the mirror's trunk back in line by hand, then dismiss it.
- A job with a mirror card is never cleared by the 7-day tidy-up, so it can't disappear unseen. Clear it by hand and the card goes with it.

The card is always raised: a mirror failing is never silent, and a mirror succeeding is a note in the job's activity ("mirrored to github").

## What is never done

- No force push, no `+` refspec, no `--force-with-lease`.
- No deleting a branch on a mirror (no `--delete`, no `:ref` refspec). A job's branch is left on the mirror after its PR merges.
- No push to a mirror that isn't a fast-forward: git refuses it, and ARIADNE doesn't try again with force. A diverged trunk is not even attempted.
- No pushing anything but a job's own `work-loop/<job>` branch and the trunk.
- No stored token, and no change to git's config.

`src/runner/mirrors.ts` is the only code that pushes to a mirror, and `test/runner/mirrors.test.ts` scans it and every git call the tests make for any of the above.

## If you already set `remote.<name>.pushurl`

A hand-set push URL on the PR remote that also points at the copy still works, and with `mirrors` set too the copy gets the branch twice (the second is a no-op). Once `mirrors` is in place, remove the extra push URL so the setting is the one source of truth.
