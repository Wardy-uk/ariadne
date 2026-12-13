# Running ARIADNE as a pilot

You've been given access to ARIADNE's repo. This page takes you from there to your first job. Until there is an
installer, you run ARIADNE from your own clone of the repo, and `npm run update` keeps it current.

## 1. Install these first

- **Node.js 24 or later**, from https://nodejs.org.
- **git 2.38 or later**, from https://git-scm.com.
- **Claude Code**, signed in with your claude.ai subscription (run `claude` once in a terminal and sign in). ARIADNE
  runs every step as Claude Code under your own sign-in, never with an API key.
- **Windows Terminal**, which ARIADNE opens a session in when you ask it to.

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

Open the **Setup screen** and work through the sign-ins it lists until each one is done. ARIADNE reads Jira and opens
pull requests as you, through those sign-ins, so it holds no passwords or tokens itself.

## 6. Add a repo

Under Up next, choose **Add a repo**. Paste your repo's clone URL (`<your repo's clone URL>`), or choose **Already
cloned** and pick its folder, and say whether it is a business repo or a personal one. A business repo gets the
guardrails (its trunk protected, and a job interrupted by a restart waits for you). ARIADNE then opens the repo once in
Windows Terminal so Claude Code can ask you to trust the folder: answer yes there.

## 7. Start a job from Up next

**Up next** suggests one ticket at a time, for example `<KEY>-123`, with why it chose it. Pick the repo the work is in
(or **Not sure: investigate first**) and choose **Start**. The job appears as a card on the board. When it needs you, a
plan to approve, a question or a command to allow, it shows under **Waiting on you**. Skip hides a suggestion for a
day; Not mine hides it for good.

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
