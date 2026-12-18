# ARIADNE

ARIADNE (Agentic Review, Implementation And Delivery, Nurtur Edition) runs a dev job, an ND ticket or a feature, as a
series of short headless Claude Code sessions: understand, plan, build, independent review, fix and PR. Each job is one
card on a board, and it waits on you only when it needs a decision. It is a Windows desktop app (Electron) that lives in
the tray. Every step runs as Claude Code under your own claude.ai subscription: ARIADNE never uses an API key and never
sees or keeps a password or token.

## Prerequisites

- Windows.
- [Node.js](https://nodejs.org) 24 or later.
- [git](https://git-scm.com) 2.38 or later.
- [Windows Terminal](https://aka.ms/terminal), which ARIADNE opens its install and sign-in tabs in.

You don't need to install claude (Claude Code), gh (GitHub's CLI) or twg (Atlassian's CLI, for Jira) first: the Setup
screen installs and signs in each one for you.

## Set up from a clone

```
git clone https://github.com/Wardy-uk/ariadne.git
cd ariadne
npm run setup
```

`npm run setup` checks Node and git (and, if either is missing or too old, says which and where to get it, before
installing anything), installs the packages with `npm ci`, checks Electron's files are really there, builds the app, and
adds an **ARIADNE** shortcut to your Start menu and desktop. It ends with `ARIADNE is set up.` If it stops, it says why
in a sentence: fix that and run it again. It is safe to run any number of times.

## Run

Choose **ARIADNE** from the Start menu or double-click it on your desktop, or, from the clone:

```
npm run app
```

`npm run app` builds the app and starts it. ARIADNE lives in the tray: closing its window leaves it running so your jobs
carry on. To stop it, right-click the tray icon and choose **Quit**.

## First run

1. **Setup screen.** ARIADNE opens on it, with a row each for claude, git, gh and twg. Use each row's button: **Install**,
   **Sign in**, then **Is this you?** to confirm the account. Sign-ins happen in each tool's own browser flow, so no API
   key or password is entered into ARIADNE. The **Setup** link in the header opens it again at any time.
2. **Add a repo.** The box opens on it while your repo list is empty. Paste a clone URL, or pick a repo you already have,
   and say whether it is a business or a personal one.
3. **Start a job.** Type a request or a ticket key into the box, or take a suggestion from **Up next**. The job appears
   as a card, and shows under **Waiting on you** when it needs an answer.

Feedback (the header's **Feedback** button, and each job's friction notes) needs twg signed in on the Setup screen, and
no file: ARIADNE carries its own feedback settings. Until twg is signed in, feedback is kept and sent later.

## Repos on TFS

ARIADNE runs git in the background, where Git Credential Manager can't ask you for a login, so a repo whose remote is on
a TFS or Azure DevOps Server needs git to have a login saved for that server first. People who use TFS through Visual
Studio often have none for the git command line. **Add a repo** checks the remote before it adds the repo, and says so if
git has no saved login for it. Save one once per server:

1. Use git 2.46 or later with Git Credential Manager (`git --version`; Git for Windows includes both). Older git can't
   do step 5: update Git for Windows first.
2. In `<scheme>://<your TFS host>`, create a personal access token with the **Code (read & write)** scope, in the
   collection the repo is in.
3. Run `git config --global credential.<scheme>://<your TFS host>.provider generic`.
4. Run `git config --global credential.<scheme>://<your TFS host>.allowWindowsAuth false`, so it doesn't try your
   Windows login.
5. Run `git config --global http.<scheme>://<your TFS host>.proactiveAuth basic`. Without it git negotiates NTLM (the
   server offers Bearer, Basic, Negotiate and NTLM) and sends the token as an NTLM login, which TFS refuses with a 401
   (TF400813).
6. In a terminal in the repo, run `git ls-remote --symref origin HEAD`. When Git Credential Manager asks, enter any
   username (it can't be empty) and the token as the password. It saves them in Windows Credential Manager.

The token is only ever typed into Git Credential Manager's prompt. The header route (`http.extraheader`) isn't needed,
and must not be used.

The same token is what lets ARIADNE make the PR on TFS. At the PR, ARIADNE asks git for that saved login (`git
credential fill`, with prompts off), holds it in memory for that one call, and sends it to your TFS server only, to ask
which API version it takes and to create the PR with its title and description filled in (the same text GitHub PRs
get, cut to 4,000 characters, the server's limit, with a line saying so). It never saves, logs or shows the login, and
sets no reviewers or work items. The card then shows the PR's own link as **PR:**. If it can't (git has no saved login,
TFS refuses it, the account can't create PRs, or TFS can't be reached), the branch stays pushed and the card falls back
to **Make the PR:**, TFS's create-PR page, with **Copy title** and **Copy description** and one line saying why.

Add a repo shows these steps worded for your server, with **Open a terminal here** (a terminal tab in the repo's folder)
and **Check again**. A job that stops on the same problem says it too, with **Open a terminal in the repo**; **Resume**
it once the login is saved.

Setup doesn't need any of this for GitHub-only work: for GitHub, git's login is gh's sign-in on the Setup screen.

## Update

A clone doesn't update itself. To update it:

```
npm run update
```

This pulls the latest `main`, runs setup again, and quits ARIADNE first and starts it again afterwards if it was
running. It refuses, and changes nothing, if the checkout has local changes (it lists the files) or isn't on `main` (it
names the branch; run `git switch main`).

## Development

| Command | What it does |
|---|---|
| `npm test` | Runs the tests (Vitest). |
| `npm run typecheck` | Type-checks the whole project (`tsc --noEmit`). |
| `npm run app:build` | Builds the desktop app into `dist/app`. |
| `npm run host` | Runs the dev host: jobs without a window, commands on stdin. Never run it alongside the app. |
| `npm run ctl -- <command>` | Sends a command to the running app or dev host (`npm run ctl -- quit` stops either). |
| `npm run engine:build` | Builds the engine and screens packages into `release/` (git-ignored). |
| `npm run dist` | Builds the Windows installer into `release/installer/`. CI does this from a `v*` tag. |

## CI and releases

**CI** (`.github/workflows/ci.yml`) runs on every pull request and every push to `main`, on `windows-latest`, the
machine a release is built on: `npm ci`, Electron's files, `npm run typecheck` and `npm test`. A failure shows on the
pull request, not when a release is cut. It reads the repo and uses no secret.

**A release** is cut by tagging a commit whose CI is green: set `package.json`'s version, merge, check the CI run on
that commit passed, then tag it `v<version>` and push the tag. `.github/workflows/release.yml` runs the typecheck and
tests again as its guard, then builds the installer, checks it and publishes it.

## More

- [`docs/pilot.md`](docs/pilot.md): the installer route, for people who aren't running from a clone, and the first job
  step by step.
- [`docs/updates.md`](docs/updates.md): how an installed ARIADNE updates itself, when it installs, how to see what
  version is running, and how to roll back.
- [`docs/engine.md`](docs/engine.md): the engine's ports and how another host embeds it.
- [`docs/feedback.md`](docs/feedback.md): how feedback reaches Jira (built-in settings, `feedback.json` an optional
  override).
- [`CLAUDE.md`](CLAUDE.md): the code's layout and the rules that are easy to break.
