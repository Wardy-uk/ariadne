# Updates

How an installed ARIADNE keeps itself up to date, how to see what it is doing, what to do when it can't, and how to
go back. (A copy run from a clone doesn't update itself: it uses `npm run update`, and About says so.)

Placeholders in this page: `<OWNER/REPO>` is the update repo you were given; `<data folder>` is
`%LOCALAPPDATA%\work-loop`.

## What an update does

An update is a GitHub release of the update repo. It carries two files: the installer (`ARIADNE-Setup-<version>.exe`)
and a manifest (`ARIADNE-release.json`) holding the installer's checksum.

1. At start, and every hour after, ARIADNE asks gh for the repo's newest release, using **your own gh sign-in**. It
   holds no token of its own and stores none.
2. If that release is newer than the version running (and isn't a draft or a prerelease), ARIADNE downloads the
   installer and manifest into `<data folder>\updates\<version>`. It keeps the download only if the installer's
   checksum matches the manifest's.
3. The banner and **About** then say "ARIADNE <version> is ready". Nothing has been installed yet.
4. The install replaces the program files only. Your jobs, repos, worktrees, settings and sign-ins are in the data
   folder and stay as they were; the new version starts with them.

## When it installs (and never while a step runs)

An update installs in one of two ways, and neither can interrupt a running step:

- **At the next start.** A staged update is installed before ARIADNE starts or resumes any step. Quit and start ARIADNE
  when it suits you.
- **Restart to install** (About, the banner, or `npm run ctl -- upgrade restart`). ARIADNE starts no new step, waits for
  every running step to finish, and says how many it is waiting for ("ARIADNE 0.2.0: waiting for 2 running steps to
  finish"). Only once none is running does it quit and install. If the installer can't start, ARIADNE stays as it was,
  the update goes back to "ready", and a notification says why.

Quitting from the tray, or `ctl quit`, never installs anything by itself. If an install fails, ARIADNE starts again on
the version you had.

## ARIADNE's own jobs, in an installed copy

A copy run from a checkout deploys a merged ARIADNE job by fast-forwarding the checkout and restarting from it. An installed copy
has no checkout to restart from: a merged ARIADNE job makes no "Restart ARIADNE" card, and the job says it ships in the next
release. The change reaches the installed copy when a release is published and the update is installed.

## Which version is running, and is an update waiting

The running version is also shown on the top bar, beside **About**.

- **About** shows the running version, the update source, when ARIADNE last looked, and **Check now**, plus the update
  line below.
- The **banner** shows a line only when there is something to act on: ready, waiting for steps, installing, or an
  install that failed.
- `npm run ctl -- upgrade` prints the version, source, state and last check; `upgrade check` looks now.

## When an update can't be found or fetched

Each of these leaves the installed ARIADNE working, as it was, with nothing staged. About says which one:

| About says | What it means |
|---|---|
| ARIADNE is up to date (`<version>` is the newest release). | Nothing newer. |
| ARIADNE is up to date: `<tag>` is a draft / a prerelease. | The newest release isn't published for installing. |
| Couldn't check for updates: gh isn't installed / isn't signed in to `<host>` | Install or sign in to gh on the Setup screen. |
| Couldn't check for updates: gh can't see `<OWNER/REPO>` | You need read access to the repo. |
| Couldn't check for updates: `<OWNER/REPO>` has no release yet | Nothing has been released. |
| Couldn't check for updates: `<tag>` has no `ARIADNE-Setup-<version>.exe` (or no `ARIADNE-release.json`) | The release is newer than yours but can't be installed: it has no installer for its own version. Tell whoever released it. |
| Couldn't check for updates: gh couldn't read `<OWNER/REPO>`'s releases: `<gh's reason>` | A download (or the read) failed, for example no network. Nothing is kept; the next check tries again. |
| Couldn't check for updates: the download … doesn't match its checksum | The installer wasn't the one the manifest describes, so it was deleted. |
| The update to `<version>` didn't install | The installer ran and ARIADNE came back on the old version. **Open log** shows why; **Try again** installs it again. It never retries by itself, but a newer release that fixes it still arrives. |

## Rolling back

To go back to the previous release: download its installer from the release page, or

```
gh release download <tag> --repo <OWNER/REPO> --pattern "ARIADNE-Setup-*.exe"
```

and run it. Your data is kept. (Installing over a newer version this way has not been tried on a real release: after
it, check that About shows the older version. If the installer refuses, uninstall ARIADNE from Settings, Apps, answer
**No** to deleting your data, then run the older installer.)

The next check will offer the newer release again, and it installs at the next start. To stay on the old version:

- ask whoever released it to mark it a prerelease (`gh release edit <tag> --repo <OWNER/REPO> --prerelease`) or delete
  it: installed copies skip drafts and prereleases, so everyone stays put; or
- on your own laptop, set `update.json`'s source (below) to a repo with no newer release.

## What a pilot needs

Two things, nothing else: `gh auth login` done (the Setup screen's gh row does it), and read access to the update repo.
No token, key or setting needs creating, and nothing is stored by ARIADNE.

## Proving the first update by hand

The release workflow proves each update on a runner (its **update-from-previous** job), but the first real one is worth watching once, on a
machine where you can see it. With 0.1.0 installed on a second Windows user:

1. As that second user: install 0.1.0 from its release, sign in to gh (`gh auth login`), start ARIADNE. About shows
   0.1.0.
2. On your own account: set `package.json`'s version to `0.1.1`, merge it, check CI is green, then tag that commit and
   push the tag (your decision, as for any release): `git tag v0.1.1` then `git push origin v0.1.1`.
3. Watch the **Release** workflow, and then its second job, **update-from-previous**, which installs 0.1.0 on the
   runner and checks it updates to 0.1.1.
4. As the second user: **About**, then **Check now**. The banner says "ARIADNE 0.1.1 is ready".
5. Choose **Restart to install**. ARIADNE comes back on its own and **About** shows 0.1.1, with your jobs and
   sign-ins as they were.

The workflow's job can only run on a tag push, so it has been tested on fakes (`test/scripts/update-e2e.test.ts`), not
on a real release, until this first one. If **update-from-previous** fails, the release is already published: delete
it, or mark it a prerelease.

## If the update repo is public

A public repo's release files, the installer included, can be downloaded by **anyone, without signing in**. Updates
would still work (gh reads them with your sign-in), but so would a download by someone outside the company. Keep the
repo private, or accept that, before making it public.

## If the repo moves to GitHub Enterprise

Updates follow a setting, `<data folder>\update.json`, which wins over the built-in default and is read at every check
(no restart):

```json
{ "source": "<HOST>/<OWNER>/<REPO>" }
```

or `npm run ctl -- upgrade source <HOST>/<OWNER>/<REPO>`. Each laptop signs gh in to that host
(`gh auth login --hostname <HOST>`). The workflow itself needs no change. To move every copy at once, release a
version whose built-in default names the new repo; copies on the old one will update to it.
