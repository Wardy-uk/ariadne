# Running ARIADNE as a pilot

You've been given access to ARIADNE's repo. This page takes you from there to your first job. Until there is an
installer, you run ARIADNE from your own clone of the repo, and `npm run update` keeps it current.

## 1. Install these first

- **Node.js 24 or later**, from https://nodejs.org.
- **git 2.38 or later**, from https://git-scm.com.
- **Windows Terminal**, which ARIADNE opens its install and sign-in tabs in, and a session when you ask it to.

Claude Code, gh (GitHub's CLI) and twg (Atlassian's CLI, for Jira) you can install from ARIADNE's Setup screen in
step 5. ARIADNE runs every step as Claude Code under your own claude.ai Team seat, never with an API key.

## 2. Clone the repo

In a terminal, in the folder you keep code in:

```
git clone <ARIADNE's clone URL>
cd <the folder it made>
```

## 3. Run `npm run setup`

```
npm run setup
```

It checks Node and git first and, if either is missing or too old, says which and where to get it, and installs
nothing. Otherwise it installs ARIADNE's packages, checks Electron (the app's window) is really there, builds the app,
and adds **ARIADNE** to your Start menu. It ends with `ARIADNE is set up.` If it stops, it says why in a sentence: fix
that, then run `npm run setup` again. It is safe to run any number of times.

## 4. Open ARIADNE

Open the Start menu and choose **ARIADNE**. No terminal stays open. ARIADNE lives in the tray: closing its window
leaves it running, so your jobs carry on. To stop it, right-click the tray icon and choose Quit.

## 5. Sign in on the Setup screen

On first run ARIADNE opens on the **Setup screen**, with one row each for claude, git, gh and twg. Each row has a tick,
or says what's missing, with one button for the next thing:

- **Install** opens a Windows Terminal tab that installs the tool (winget for claude, git and gh; Atlassian's own
  installer for twg). Accept what it asks; the row moves on by itself once the tool is found.
- **Sign in** opens the tool's own sign-in in a tab. Finish it in your browser; the row ticks once the tool says you
  are signed in, and then you can close the tab.
- **Check again** reads a row again, for example once you have been given access to a repo or to Jira.

A row can also say what a sign-in can't do yet: twg that can't read your Jira project, gh that can't read one of your
repos, or claude signed in without a Team seat. Ask whoever gives out that access.

ARIADNE reads Jira and opens pull requests as you, through each tool's own sign-in: it never asks for, sees or keeps a
password or token. It checks again daily, and if a sign-in lapses during a job, the job shows "twg is signed out: sign
in again" under **Waiting on you** with the button, and carries on by itself once you have signed in. The **Setup**
link in the header opens the screen at any time.

## 6. Add a repo

Under Up next, choose **Add a repo**. Paste your repo's clone URL (`<your repo's clone URL>`), or choose **Already
cloned** and pick its folder, and say whether it is a business repo or a personal one. A business repo gets the
guardrails (its trunk protected, and a job interrupted by a restart waits for you). ARIADNE then opens the repo once in
Windows Terminal so Claude Code can ask you to trust the folder: answer yes there.

**A repo on TFS.** If the repo's remote is on the on-premises TFS (a clone URL with `/_git/` in it, on a server that
isn't dev.azure.com), Add a repo sees that and says so: there is nothing to edit. Its PRs are made on TFS's own page.
When a job reaches the PR, ARIADNE pushes the job's branch to TFS with your own git login, as you push today, and the
card shows **Open the PR in TFS**: it opens TFS's create-PR page with both branches filled in, beside the PR's title and
description, each with a Copy button. ARIADNE sees the PR merged once the branch is in the trunk (a squash merge it
can't see: use **It is merged** then). When a repo moves to GitHub, it goes back to GitHub's flow by itself.

## 7. Start a job from Up next

**Up next** suggests one ticket at a time, for example `<KEY>-123`, with why it chose it. Pick the repo the work is in
(or **Not sure: investigate first**) and choose **Start**. The job appears as a card on the board. When it needs you, a
plan to approve, a question or a command to allow, it shows under **Waiting on you**. Skip hides a suggestion for a
day; Not mine hides it for good.

## 8. Feedback

The **Feedback** button in the header, on every screen, sends what happened and what you expected (bug, confusing or
idea) straight to Jira, assigned to the feedback owner, with no card: ARIADNE adds its version, the screen and the open
job. Tick **Include a screenshot of this window** only when the window shows nothing confidential. Each job's steps
also note their friction (cards they kept hitting, unclear parts of the brief), and ARIADNE raises it when the job ends.

It needs one file, `feedback.json`, in ARIADNE's data folder (`%LOCALAPPDATA%\work-loop`). Ask the feedback owner for
the values:

```json
{
  "space": "<SPACE KEY>",
  "owner": "<the feedback owner's email>",
  "fields": { "Work Classification": "General Maintenance" }
}
```

It holds no password or token: twg sends with its own sign-in. Until the file is there, or while twg is signed out,
your feedback is kept and sent later, and the board says why. `docs/feedback.md` has the rest.

## Updating

```
npm run update
```

It pulls the latest `main` and runs setup again. If ARIADNE is open, it quits it first and starts it again once
setup has finished. It refuses, and changes nothing, when:

- **the checkout has local changes**: it lists the files. Move or remove them, then run it again. Your clone is
  for running ARIADNE, not for changing it.
- **the checkout isn't on `main`**: it names the branch. Run `git switch main`, then run it again.

If the pull or setup fails, it says so and leaves ARIADNE closed: fix what it says, run `npm run setup`, and start
ARIADNE from the Start menu.
