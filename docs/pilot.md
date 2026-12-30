# Running ARIADNE as a pilot

You've been given read access to ARIADNE's update repo, `<ARIADNE's update repo>` (as `OWNER/REPO`). This page takes
you from there to your first job. You install ARIADNE from a release and it keeps itself up to date, through your own
gh sign-in: ARIADNE stores no password or token, and neither do you.

## 1. Install these first

- **git 2.38 or later**, from https://git-scm.com (it brings Git Bash, which Claude Code runs ARIADNE's approval
  hook in).
- **gh**, GitHub's CLI: `winget install --id GitHub.cli -e --source winget`, then `gh auth login` and sign in with the
  GitHub account that was given access.
- **Windows Terminal**, which ARIADNE opens its install and sign-in tabs in, and a session when you ask it to.

Claude Code and twg (Atlassian's CLI, for Jira) you can install from ARIADNE's Setup screen in step 4. ARIADNE runs
every step as Claude Code under your own claude.ai Team seat, never with an API key. You don't need Node.js.

## 2. Download and run the installer

In a terminal:

```
gh release download --repo <ARIADNE's update repo> --pattern "ARIADNE-Setup-*.exe" --dir <a folder of yours>
```

Then run the `ARIADNE-Setup-<version>.exe` it downloaded. It installs for you only, into your own AppData, with no
admin prompt (Windows SmartScreen may ask once: choose **More info**, then **Run anyway**). It adds **ARIADNE** to your
Start menu and your desktop, sets ARIADNE to start when you sign in to Windows, and opens it.

### What you should see

The installer is **unsigned**, so Windows will say so. On a first install, this is what is right:

- **SmartScreen** says "Windows protected your PC" and names an unknown publisher. That is expected: choose
  **More info**, then **Run anyway**. There is no admin (UAC) prompt; if there is, stop and tell us.
- **The icon**: ARIADNE's red ball of thread, on the Start menu entry, on the desktop shortcut, and on the taskbar button
  while ARIADNE is open. If the taskbar shows a plain Electron atom instead, tell us.
- **Setup opens first**, with four rows: claude, git, gh and twg. Some say what they need: that is normal on a new machine.
- **Add a repo** is the first thing the board offers, and the repo list is empty: ARIADNE starts with none of anyone's
  repos, settings or jobs.
- **Closing the window** leaves ARIADNE in the tray; **Quit** from the tray icon ends it.
- **Uninstalling** (Windows Settings, Apps) keeps your data (`%LOCALAPPDATA%\work-loop`) unless you answer **Yes** to its
  question.

Every release is checked for this before it is published: CI installs the built installer, starts the installed ARIADNE
on a first run, and fails the release if it doesn't reach Setup with those four rows and no repos.

## 3. Open ARIADNE

Open the Start menu and choose **ARIADNE**, or double-click **ARIADNE** on your desktop. ARIADNE lives in the tray:
closing its window leaves it running, so your jobs carry on. To stop it, right-click the tray icon and choose Quit.

## 4. Sign in on the Setup screen

On first run ARIADNE opens on the **Setup screen**, with one row each for claude, git, gh and twg. Each row has a tick,
or says what's missing, with one button for the next thing:

- **Install** opens a Windows Terminal tab that installs the tool (winget for claude, git and gh; Atlassian's own
  installer for twg). Accept what it asks; the row moves on by itself once the tool is found.
- **Sign in** opens the tool's own sign-in in a tab. Finish it in your browser; the row ticks once the tool says you
  are signed in, and then you can close the tab.
- **Is this you?** asks you to confirm each account once: **Yes**, or **Switch account**.
- **Check again** reads a row again, for example once you have been given access to a repo or to Jira.

A row can also say what a sign-in can't do yet: twg that can't read your Jira project, gh that can't read one of your
repos, or claude signed in without a Team seat. Ask whoever gives out that access.

At the foot of the screen, **Start ARIADNE when I sign in to Windows** is on: untick it if you'd rather start it
yourself.

ARIADNE reads Jira, opens pull requests and downloads its updates as you, through each tool's own sign-in: it never
asks for, sees or keeps a password or token. It checks again daily, and if a sign-in lapses during a job, the job shows
"twg is signed out: sign in again" under **Waiting on you** with the button, and carries on by itself once you have
signed in. The **Setup** link in the header opens the screen at any time.

## 5. Add a repo

Your repo list starts empty, so the box opens on **Add a repo**. Paste your repo's clone URL
(`<your repo's clone URL>`), or choose **Already cloned** and pick its folder, and say whether it is a business repo or
a personal one. A business repo gets the guardrails (its trunk protected, and a job interrupted by a restart waits for
you). ARIADNE then opens the repo once in Windows Terminal so Claude Code can ask you to trust the folder: answer yes
there.

**A repo on TFS.** If the repo's remote is on the on-premises TFS (a clone URL with `/_git/` in it, on a server that
isn't dev.azure.com), Add a repo sees that and says so: there is nothing to edit. When a job reaches the PR, ARIADNE pushes the job's branch to TFS with your own git login, as you push today, and makes
the PR there itself, with its title and description filled in, using the same saved token (Code (read & write)). The card
then shows the PR's own link, and **Open the PR in TFS**. If it can't make the PR (no saved login, TFS refuses it, the
account can't create PRs, or TFS can't be reached), the branch stays pushed and the card shows **Make the PR:**, TFS's
create-PR page with both branches filled in, beside the PR's title and description with **Copy title** and **Copy
description**, and one line saying why. ARIADNE sees the PR merged once the branch is in the trunk (a squash merge it
can't see: use **It is merged** then). When a repo moves to GitHub, it goes back to GitHub's flow by itself.

### Repos on TFS

ARIADNE runs git in the background, where Git Credential Manager can't ask you for a login, so a repo whose remote is on
a TFS or Azure DevOps Server needs git to have a login saved for that server first. People who use TFS through Visual
Studio often have none for the git command line. Add a repo checks the remote before it adds the repo, and says so if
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

The Setup screen doesn't need any of this for GitHub-only work: for GitHub, git's login is gh's sign-in there.

## 6. Start a job from Up next

**Up next** suggests one ticket at a time, for example `<KEY>-123`, with why it chose it. Pick the repo the work is in
(or **Not sure: investigate first**) and choose **Start**. The job appears as a card on the board. When it needs you, a
plan to approve, a question or a command to allow, it shows under **Waiting on you**. The card has four actions:
**Start**, **Skip** (hides the suggestion for a day), **Not mine** (hides it for good) and **Add to project**.

**Add to project** puts the suggested ticket into one of your projects as a planned job, without starting it. With one
open project it goes straight there; with several it asks which first; with none it is greyed. It opens that project's
screen on **Add a job**, **From Jira**, with the ticket already found and ticked, so you can see its parent or epic and
its linked items before you decide. Choose the repo and phase, press **Read and check**, then **Add**: the job is added
the same way as any other Add a job from Jira (a ticket already in a project is refused, saying where). The job is
offered in the project and you start it when you choose. Add to project starts no job and writes nothing to Jira, and
once the ticket is in a project, Up next stops suggesting it. A ticket that needs more than one repo is added as parts:
see **One ticket, two repos** below.

### One ticket, two repos

A job is one repo, and a change over more than one repo is too big for a single job. When one ticket needs a change in
two repos, split it into **parts** in a project: each part is its own job, with its own repo, request, done when and PR.

1. In the project's **Add a job**, **From Jira**, add the ticket as usual. That is its first part.
2. Find the same ticket again (by its key) in the same project. The row shows where the first part is
   (`In <project> as <id>`) and offers **Add as part 2?**, naming the first part. Tick it, choose the second repo, press
   **Read and check**, write that part's request and done when, then **Add**. Adding the ticket again without ticking
   that box is refused with the same question. A ticket that is in a different project is still refused, saying where.
3. The parts read `<KEY>-123, part 1 of 2` and `<KEY>-123, part 2 of 2`, in the plan and on their job cards.
4. **Order.** Set **Depends on** for the part that needs the other's change to be in first, so the repo whose change the
   other depends on goes first: the second part is not offered until the first has merged (**Start anyway** still
   starts it before then). A part with nothing to wait for is offered at once.
5. **Jira is written once.** Each part keeps its own Jira cards and its own PR. The ticket is claimed (assigned to you,
   moved to In Progress, the internal notes) when the **first part starts**: the part started later drafts no claim and
   goes straight to its build. It is resolved (the notes that the fix is merged, and the move to Done) only when the
   **last part has merged**: the earlier parts to merge draft nothing for it. A part that is still planned, offered,
   waiting, running, **skipped** or ended without merging holds the resolve back, so if you drop one part, resolve the
   ticket by hand in Jira. A part's PR moves the ticket to To Peer Review with its link once; a later part's PR finds it
   already there, so that part's link stays on its own PR card and in the PR itself.

Up next doesn't suggest a ticket once any part of it is in a project. Parts are made through a project's **Add a job**
(which Up next's **Add to project** opens); a ticket key typed into the box's **New job** still makes one ordinary
ticket job.

### Start on a busy repo: the queue

ARIADNE runs one job at a time on a repo (a job holds its repo until it is in **Done**, whoever started it). That rule
stays. What **Start** does when the repo is busy is queue the job instead of refusing it, so you can line up what you
want next without coming back at the right moment.

- **Start** on a planned job whose repo has another job not in Done (or a start still being added) records a **queued
  start**. Its row in the project says `Waiting for <repo> (behind <job id>)` and shows **queued** with **Take it off the
  queue**. If you chose **Start anyway** (it waits on a dependency that hasn't merged), the row adds `· Start anyway`,
  and that choice is remembered. A job that waits on a dependency and was queued without Start anyway stays queued until
  the dependency merges; its row says what it waits on, and you can still choose **Start anyway** on it.
- A queued start is only a note of what you asked for. It is not a job: nothing runs, nothing is spent, no card or
  notification is raised for it, and it never counts under **Waiting on you**. It survives restarting ARIADNE.
- **When the repo frees** (the job holding it reaches Done or is closed), the first queued start on that repo begins at
  once, **even with keep going off for the project**, because you pressed Start. Then the next queued start on that repo
  waits until that job is done. Queued starts on different repos begin together, one per repo. A queued start never
  overtakes a start already being added, and keep going's own pass is unchanged: it never starts a job you didn't start
  or switch it on for, and when both want the same repo on the same pass, keep going's pick goes first.
- **The order** is the project's working order (phase, then Must, Should, Could, then list position) unless you change
  it. The queued starts are listed in the order they will run under **Up next** and at the top of the board's first
  column (**Queued**). Each has **Take it off the queue**, **▲ / ▼** (past the nearest queued start on the same repo) and
  can be dragged onto another to go before it. **Take it off the queue** also works from the project row, at any time.
- **When something changed.** If a queued job is removed from its project file, made Won't, done elsewhere, given a
  problem, its repo is no longer added, or it was started some other way, it leaves the queue with a short grey note on
  its row (`Taken off the queue: …`, kept until you start it again or restart ARIADNE) and a line in the app's relaunch
  log. It never starts a job whose plan changed. A project file or `repos.json` that doesn't read leaves the queue
  alone until it does. While a restart is waiting to happen, queued starts wait too.
- Start still refuses what waiting can't cure: no such project or job, done outside the project, an Add a repo step, a
  repo that isn't added, a job with a problem, one already running or already merged.
- `ctl start <project> <item>` queues the same way (it prints `queued … behind <job>`); `ctl queue` lists the queue in
  order (`nothing queued` when it is empty); `ctl unqueue <project> <item>` takes one off; `ctl project <name>` marks a
  queued job `queued behind <job>`.

### What ARIADNE does with a ticket

ARIADNE only takes the easier, smaller code changes. Big work and tickets that aren't code go somewhere better, so
every ticket job starts by deciding which of three things it is, and says why (the plan card shows it as `Outcome:`).
Each one ends in a result the job shows, never a dead end:

- **Answer.** The ticket needs no code (a question, a data check, an automated report). The job ends in Done as
  **Answered**, and the job screen shows the finding: what was asked, what was found, the evidence, a suggested reply
  and what is still unknown. Posting it is one press: a card shows the exact text, editable, with **Post as comment on
  `<KEY>`**, and nothing is posted before you press it. On an ND ticket it is an ordinary comment (ND has no customer
  access, so every comment there is internal). On a linked NT ticket, which is customer-facing, it is only an internal
  note, which ARIADNE reads back to check it came back internal: never a public comment. The suggested customer reply
  stays text for you to copy: ARIADNE never sends a customer anything. A job started from free text (no ticket) shows
  its finding and has nothing to post. An answer that needs your approval is different: see **Questions for you**,
  below.
- **Small code change.** The usual steps: plan, build, independent review, fix, PR.
- **Hand off to proper dev.** Too big for ARIADNE. The job ends as **Handed off** (its own colour on the board, not
  Done-green and not Ended-grey) with a handoff.md: where in the code it lives, what is involved, a suggested approach,
  and which limit it is past. If the branch has work, ARIADNE commits it and keeps it, and the hand off names the branch
  and commit. Nothing is pushed or thrown away: the investigation is the product. An investigation (**Not sure:
  investigate first**) ends in one of the same three, beside "found the repo".

**What counts as small** is decided from the work, not from the agent's word. A job is handed off when its plan or its
diff touches more than **5 files** or about **200 changed lines** (added plus deleted; lock files and generated files
aren't counted), any **migration or schema file** (and any `.sql`), or **more than one repo**. It is checked twice: when
the plan is written (from its file list, shown on the plan card), and again from the real diff after the build and after
each fix. That second check is a tripwire: when the diff is past a limit, the job stops at the end of that step, before
the review, and shows a card with the limit, the measure and two buttons. **Hand off** is the default. **Carry on
anyway** is your decision: it is recorded on the job, with your name and the time, lifts only those limits for that job,
and goes on to the review. A job marked Hard is held to the same limits.

**What Carry on covers.** Every later step of that job (a build run again, the fix, the recheck and the review) is told
in its context which limits you carried on past, the figures the card showed, and who and when. The build and fix steps
then no longer hold themselves to the limits named (a limit you did not carry on past still holds), so a fix that needs more files than the build had is made, not declined with
a "Builder:" note. They still fix only the findings, refactor no adjacent code, and never split the work or leave pieces
out to get under a limit; the reviewer still checks every file. After a fix, the files and lines you carried on past stay
lifted only up to **1.5 times** what the card showed (7 files allows up to 11; 589 lines allows up to 884). A fix that
takes the diff past that raises the card again, with the new figures. The build's own check is not affected by this
margin. A job you never carried on is unchanged: a fix past the limit still stops, with "Builder:" under the finding,
and you decide.

To change the limits for a repo, edit its entry in `repos.json` (in ARIADNE's data folder, `%LOCALAPPDATA%\work-loop`):

```
"small": { "files": 8, "lines": 400 },
"neverSmall": ["db/*", "!db/seed/*"]
```

`small` sets either number. `neverSmall` adds paths that are never small, to the defaults (migrations, schema files and
`.sql`): `*` matches any characters and makes the entry match the whole path, otherwise an entry is a prefix, and a
leading `!` leaves a path out. A value ARIADNE can't read stops the step with the reason: it never quietly uses the
default instead.

### Questions for you: a design that needs your approval

A job whose done-when asks for your approval ("the engineer approves the plan") or whose finding has questions only you can
settle does not end as an answer. It stops as **Waiting on you** and asks, so you never copy text into a chat.

**How ARIADNE knows.** The one signal is a marked section in the finding, a heading the method fixes exactly
(`QUESTIONS_HEADING` in `src/core/questions.ts`, written out in `method/README.md`): a numbered
list, one question per item, each with the step's recommended answer on the next line as `Recommended: …`. The
understand step is told to write it when the done-when needs your approval (the approval itself is the first question).
Nothing else counts: the done-when's wording is not read, and questions written as prose in the suggested reply are
not asked. A finding without that section ends as an Answer exactly as above, and so does every investigation that has
none.

**The card.** It shows one question at a time, "Question 2 of 5", with the recommended answer, and three choices:

- **Take the recommendation** records the recommended answer as your answer (marked as taken).
- **Answer differently** records what you type in the box.
- **Not now** stops asking. The job ends as an ordinary answer, with your answers so far kept, and no card stays in your
  way. **Ask me these** on its job screen brings the card back at the first question still open.

After each answer the next question comes up, and "Decided so far" lists what you have already answered. Only your click
answers: a session never answers its own job's questions, the names recorded are the app's (the Jira account confirmed on
Setup, else "you"), and nothing in Jira or anywhere else is written because a question was answered. A Jira card the job
already had (an ND comment of the finding) is still its own card, posted only when you approve it.

**Answered and approved.** When every question has your answer the job ends in Done as **Answered and approved**. The
job screen lists each question and your answer beside the finding, and the project row shows them under "What was
decided". A project counts an approved answer as done, as it counts a merge: the planned job leaves **Ended**, Hide done
hides it, the next jobs that depend on it are offered, and the progress line says "n merged or approved" in a phase that
has one. An answer that was never approved (an ordinary answer, or one you left with Not now) keeps its behaviour: it
ends, and the row offers Start again.

**Putting right a job that ended before it asked.** An answered job whose finding still has an open-question section
(the multi-repo design job is the case) shows **Ask me these** on its job screen. It reads the stored finding, raises the
card, and runs nothing: no step starts and nothing is spent. It reads that same section, and, only for this button,
older headings such as `## Open questions`. It is offered while the job is on the board and not approved; once cleared
its worktree, and with it the stored finding, is gone.

### Triage a ticket: one verdict, nothing sent

When you want to know what to do with an ND or NT ticket, not to fix it, use **Triage this ticket** in the New job box's
Repo list and type just the key (`ND-<number>` or `NT-<number>`, in any case; any other text is refused under the box). There is no repo to pick: the job
runs understand alone, in a plain folder, with no worktree and no branch. It reads the ticket and its links, searches the known
repos and the GitHub orgs read-only, and changes no code, writes nothing to Jira and sends nothing.

It does the cheap checks first (already fixed, a duplicate, part of a linked cluster, waiting on someone) and stops digging when
one settles it. It then ends in Done with exactly one verdict:

| Verdict | Meaning | Also shows |
|---|---|---|
| close | nothing more to do | |
| reply | all it needs is an answer to the customer | the draft reply |
| support fix | support can put it right without code | the steps, how to check they worked, the draft reply |
| code fix | it needs a code change, in the place the evidence names | |
| escalate | it belongs to someone else (named in the next step) | |
| need information | it can't be judged yet | the drafted question and who it is for |

Every verdict shows its confidence (high or low), which cheap check settled it (or none), the evidence it rests on and the next
human step. The card's middle line reads like `Triage: code fix (high confidence): <next step>`; the job screen has a Verdict
section with each draft in its own box marked "Draft for a person to send: ARIADNE sends nothing", and a Copy button. A draft
reply or question is text for you: ARIADNE never sends it to a customer. A triage never claims its ticket (no assign, no move to
In Progress, no "picked this up" note, on an ND or an NT). Once the verdict is in, the job offers one Jira card holding the verdict
text: "Post as comment on <ND ticket>" for an ND ticket, or "Internal note on <NT ticket>" for an NT. You can edit it; nothing is written until
you approve it, and Skip writes nothing. Until you do one or the other the job waits on you.

A triage that writes no verdict, an unknown one (`maybe`), a confidence that isn't high or low, no evidence or next step, a
missing section for its verdict, or more than one result file stops with the reason; Resume tells the step. Acting on a verdict
is yours, or a job you start afterwards, except one: a code fix.

**An escalate verdict drafts the Tier 3 screen.** The escalation SOP (in the t2-daily-workflow skill) says an escalation needs the whole
screen filled in, so the Verdict section of an escalate gets an **Escalation draft** block: the four escalation conditions (full
diagnosis, reproduction steps, a Tier 2 colleague has agreed, resolution attempted at Tier 2) and the seven fields, TL;DR, Agent
Summary, Escalation Reason, Troubleshooting Performed, Issue Environment, Expected Outcome and Development Details, each with its
Jira field id in small grey type and its own Copy button. A field the step couldn't fill (or left as `[...]`) reads "Gap: fill
this in" and its Copy is off; a colleague's agreement is always "confirm with a colleague first", whatever the step wrote. ARIADNE
only drafts: it never moves the ticket, changes its tier or writes these fields to Jira (the verdict's own Jira card is the
same comment or note as before and does not hold them). You paste each field into Jira yourself, after a colleague has agreed.
**Check the ids once:** the seven `customfield_` ids come from the t2-daily-workflow skill and have not been checked against live
Jira. Read the ticket's Tier 3 screen fields with a twg field read, and if one differs change it in `ESCALATION_FIELDS`
(`src/core/triage.ts`); the id is only a label on the panel, so a wrong one misleads but breaks nothing.

**A code fix carries on into a build.** When a triage you started for one ticket (the box's Triage this ticket) ends with a code
fix verdict, ARIADNE starts the ticket job itself, with every usual gate: its size limits, the plan gate when the change is
visible, the independent review and the PR and merge cards. The ticket job claims the ticket as any ticket job does (the assign
and In Progress cards, each needing your approval); the triage itself still claims nothing, and its own verdict card is as
before. The triage's Verdict section then says "Carried on as <job> in <repo>".

- **The repo is certain** when exactly one repo in `repos.json` serves the ticket's Nurtur Product: the job starts there with no click.
- **The repo is not certain** (no repo serves the product, several do, the ticket has no product, or twg can't be read, or isn't
  confirmed on Setup): one card on the triage, "Which repo for the code fix?", lists the repos it named first and then the others.
  **Start there** starts the ticket job in the one you pick; **Not now** drops the card and starts nothing (start the ticket
  from the box when you want it). The card is one card, whatever the number of candidates, and a restart never raises a second.
- **Never from a bulk run.** A triage marked `bulk` (nothing sets it yet: the box's Triage this ticket never does, and a future
  bulk run will) never starts a build or asks which repo, whatever its verdict.
- Any other verdict (close, reply, support fix, escalate, need information) starts nothing, as before.

### Ask Claude to change a drafted note or comment

A card that drafted text for a Jira ticket (the finding's comment on an ND ticket, its internal note on a linked NT
ticket, and the notes ARIADNE writes when a job starts or its PR merges) has a **Follow-up for Claude** box under the
text. Type what you want changed ("shorter", "say this is a data check", "also look at the billing export") and press
**Ask Claude**. Claude revises the draft in the same session that read the ticket, so it already has the ticket and its
finding to hand, and the new text replaces the one in the box. The card then waits for you as before.

- **Your edits are the starting point.** If you have changed the text in the box by hand, Claude starts from your
  edited text, not from the first draft.
- **Earlier texts are kept.** Each text a revision replaces stays on the card under **Earlier drafts**, and the job's
  activity records what you asked.
- **A failed try keeps the draft.** If Claude can't be reached, is signed out, sends back nothing or the app stops
  meanwhile, the card says why in red, the text is as it was, and the follow-up box stays open to try again.
- **It costs like any run.** A follow-up uses the model and effort of the step that wrote the draft, and shows on the
  job's runs and in Today's cost like any other run.

**What a follow-up cannot do.** It can only read (Read, Grep and Glob) and answer with text. It cannot post, skip or
approve anything, write to Jira, run a command or change a file, and it cannot answer a card. ARIADNE, not Claude, puts
its reply into the box. Nothing reaches Jira until you press **Post** (or **Write it**) yourself, and **Post** and **Skip**
are off while Claude is revising. The other cards are unchanged: a question already takes a typed reply, and the plan,
approval, deploy, size-limit and data cards are decisions, not drafted text, so they have no follow-up box.

### Data cards: SQL for you to run

ARIADNE never touches a database: it holds no login, stores no password or connection string and runs no query. When a
step (understand, plan, build or fix; never a reviewer) needs live data, it writes `.work-loop/data-request.md` and ends
its turn, and the job shows a **data card** in Waiting on you: the database, what the step wants and why, the SQL with a
**Copy** button, and a box to paste the result into. You run the SQL yourself, in SSMS or Azure Data Studio, paste the
rows and press **I ran this**. The same step carries on with the result, told it is live data. ARIADNE records who ran it
(the Jira account confirmed on Setup, never what the window says), when, and the ticket key.

- **Read card** (amber). SELECT only. ARIADNE refuses a request with INSERT, UPDATE, DELETE, MERGE, DROP, ALTER,
  TRUNCATE, EXEC or EXECUTE in it, a `SELECT INTO`, or a `SELECT *` with neither `TOP` nor `WHERE` (`COUNT(*)` is fine).
  A keyword inside a string or a comment doesn't count. The step is stopped with each reason, and Resume tells it.
- **Fix card** (red, headed "Run this FIX: it changes live data"). Offered only once a read card has been answered in the
  same job. It must hold, in order: a preview SELECT with a `-- expected: N` comment before it, a before-values SELECT,
  `BEGIN TRAN`, one UPDATE or DELETE with a WHERE, a check of `@@ROWCOUNT` against N that does `ROLLBACK` when it differs,
  and `COMMIT`. It refuses a missing WHERE, DROP, TRUNCATE, ALTER, EXEC, INSERT and MERGE. Run the preview first and
  check the count is what the card says before you run the rest.

The checks are a guard, not a parser: they read the SQL's keywords and order, so they may refuse SQL that is odd but
valid, and they don't prove a transaction is right. Read the SQL before you run it.

**Tables nothing may query.** Put them in `data-guards.json` in ARIADNE's data folder (`%LOCALAPPDATA%\work-loop`):

```
{ "neverQuery": ["dbo.Customers", "Payments"] }
```

A read or fix card whose SQL names one of them (with or without the schema or brackets, in any case) is refused, naming
the table. No file means no guards. A file that doesn't read, or that holds any key but `neverQuery` (so it can never hold
a credential), stops the step with the reason: it is never treated as no guards.

**What comes back is masked and capped.** Email addresses become `[email]` and phone numbers `[phone]` before the step sees
them (any long run of digits, spaces and dashes counts as a phone number, so a long id or a timestamp may be masked too).
A result is cut to the first 200 lines or 50 KB, whichever comes first, and says it was cut. A paste holding a connection
string, a password, a token or a key is refused whole: nothing is kept or sent, and the card says why. Paste only the rows.
The result itself is not kept on the job; the job keeps only who ran it, when, which database and how many lines.

### A failed deploy check: the live commit isn't here

A merged job's deploy starts by asking the live machine which commit it runs (the recipe's `deployedSha`). If that commit
isn't in your checkout, the deploy stops before step 1 and the card says "Deploy failed: deployedSha: the live commit
1a2b3c4 isn't in …". ARIADNE has already fetched the trunk by then; if the commit is still missing it reads (only reads)
the live machine and the trunk, and the card says which of three things it is:

1. **The same content under another commit id.** The live machine's commit has the same file tree and the same parent as
   a commit on the trunk: one change that was committed twice. The card shows **Realign `<host>` to `<sha>`** and, above
   it, exactly what it runs: one `git push` from your checkout that puts the matching commit on the host (onto a new ref
   named `refs/ariadne/realign-<sha7>`, never a branch, never forced), then one command on the host over ssh that moves
   that checkout's branch to the matching commit with `git update-ref`. Nothing runs until you press the button and
   answer its question. The host command refuses, moving nothing, unless the branch is checked out and still at the live
   commit, both commits have the same tree, and no tracked file has an uncommitted change (untracked files are fine). No
   file changes, and the old commit stays in the host's reflog. Then the deploy runs again from its first step, so the
   check is made again. What ran and its result are on the job (and in the failed attempt's log). If the host refuses,
   the card says why and you can press it again once that is put right. When the host has uncommitted changes to tracked
   files the card says so and offers no button.
2. **The host has commits the trunk doesn't.** A real difference. The card lists them (Open log has the whole list) and
   offers no reset: bring them into the trunk with a pull request or by hand, then **Deploy now**. **Leave it** stops
   the card waiting on you.
3. **ARIADNE couldn't tell.** The card says why: ssh failed, the host didn't answer as a git checkout, the recipe has no
   `checkout`, and so on.

For the first two, ARIADNE needs the host's checkout path. Add `checkout` beside `host` and `command` in the recipe's
`deployedSha` in `repos.json`:

```
"deployedSha": { "host": "<host>", "command": "git -C /srv/app rev-parse HEAD", "checkout": "/srv/app" }
```

It is optional (a recipe without it works as before, and a failed check is the third case). It must be an absolute path
made of letters, digits and `. _ - @ +`, and it needs a `host`. The host is reached with your own ssh login, as the
recipe's other host steps are: ARIADNE stores and shows no credential.

## 7. Feedback

The **Feedback** button in the header, on every screen, sends what happened and what you expected (bug, confusing or
idea) straight to Jira, assigned to the feedback owner, with no card: ARIADNE adds its version, the screen and the open
job. Tick **Include a screenshot of this window** only when the window shows nothing confidential. Each job's steps
also note their friction (cards they kept hitting, unclear parts of the brief), and ARIADNE raises it when the job ends.

There is nothing to set up: ARIADNE carries its own feedback settings, the same in a clone and an installed copy. What
feedback needs is **twg signed in** on the Setup screen. It holds no password or token: twg sends with its own sign-in.
While twg is missing or signed out, or if Jira refuses an item, your feedback is kept and sent later, and the board says
why ("Feedback waits for twg: sign in on the Setup screen", or Jira's own reason).

A `feedback.json` in ARIADNE's data folder (`%LOCALAPPDATA%\work-loop`) is an optional override that replaces the
built-in settings whole; most people never need one. `docs/feedback.md` has the rest.

## 8. Chat

The **Chat** link in the header (beside Plans) opens a conversation with ARIADNE, in plain language: "what is running
and why", "show me this job's findings", "which project items are still planned". One conversation is kept between
sessions of the app, in ARIADNE's data folder; **New chat** files it away and starts an empty one. Under each answer it
shows what it read, one line per read, and a reply takes a moment ("Thinking…"): send the next message once it has come.

**What it can read.** Before each message ARIADNE takes a copy of its own state and the chat reads only that copy, with
the Read, Grep and Glob tools: every job (title, step, what its card waits on, PR link, deploy line, request), the
projects and their planned jobs, the runs (model, effort, cost, time), `repos.json` and `feedback.json`, the end of the
app's logs, and a job's `brief.md`, `done-when.md`, `plan.md`, `findings.md`, `finding.md`, `handoff.md`, `summary.md`
and `update.md` where its worktree still has them. It is a copy: if a card was answered a moment ago, ask again.

**What it changes: nothing yet.** This first version is read-only. Asked to add a project item, change a repo's entry or
the feedback settings, or start a job, it says it can't. Asked for a code change it makes none: it says that adding the
change to a project as a planned job isn't available in the chat yet, and you add it with **Add a job** on the project
screen. Changing things from the chat comes later, and only with a before-and-after shown first and your yes.

**What it will never do from the chat**, now or later: approve or deny a card, OK a plan or send it back, merge, deploy,
use Restart now, write to Jira, or delete or clear anything. Those stay on the cards, and the chat can show you the card
and where it is. A chat never answers a card, its own or another job's.

**Nothing secret is shown.** Passwords, keys, tokens and connection strings in anything it reads are replaced with
`[hidden]`, and a field in `repos.json` or `feedback.json` whose name looks like a key (token, secret, password, anything
ending in key) is not copied at all. Email addresses and phone numbers become `[email]` and `[phone]`. The same masking
applies to what you type and to what it says before either is saved or sent, so the saved conversation holds none of them.
Still, don't paste a password into the chat.

**Model and cost.** The chat has its own row in **Options**, called Chat (Sonnet, medium until you change it), and Reset
to defaults restores it. Each reply is a run like any other: its cost counts in the header's "Today". It uses your
Claude sign-in, so if claude is missing or signed out the chat says so and keeps your message and the conversation.

**The phone.** The chat is in the app only. The phone's view of ARIADNE is unchanged and has no chat. A phone chat could
later reuse the same pieces (the snapshot, the read-only tools and the turn), sent through the same collect the phone's
approvals use; it isn't built.

## 9. Add a job from NEURO

A task in NEURO (or the SAiM chat) can queue one action that **plans** a job in one of your projects: `target: "project"`,
`verb: "add-job"`, `ref` the project's name, and a `job` field:

```
{ "repo": "<a repo name>", "request": "<what to do>", "doneWhen": "<optional>", "moscow": "<optional>",
  "neuroTask": { "id": "<the NEURO task id>", "title": "<its title>" } }
```

It goes through the same code as **Add a job** on the project screen, so the same checks hold, and the job takes the
next free id at the bottom of its rating in the project's **current phase**. `doneWhen` left blank becomes "The work in
NEURO task "<title>" is done." (edit it in the project file); `moscow` left out is Should. `neuroTask.id` is 1 to 60
letters, digits or `_ . : -`; its title is cut to 120 characters and anything that looks like a secret is hidden.

**It only plans.** The new job appears on the project as *offered* (the NEURO task is kept on it in the project file), and you
start it on the laptop when you choose. The action can add one planned job to a project and nothing else: it cannot
start, change, skip, move or delete any job, and every existing job in the file is left exactly as written. (Keep going never starts a job planned from NEURO, even where it is on for the project and even if the phone switched it on:
a job that carries a NEURO task is yours to start on the laptop.)

**Refused, with the reason, and nothing written** (NEURO gets the reason back as the action's result, 300 characters at
most):

- no project of that name, or a project that is **closed** (every job in it has merged), or one with **no phase yet**
  (plan its first phase on the laptop);
- a repo that isn't in `repos.json` (the reason names it), a missing or non-text `repo` or `request`, or a missing or
  malformed `neuroTask.id`, naming the field;
- a NEURO task already added, in this project or any other, ignoring case: "NEURO task 41 is already in Phone as D4".

The activity line is "added from NEURO: <title>" or "refused from NEURO (add-job): <reason>" (a planned job has no job
of its own yet, so it is noted under its project's key, and shows in the activity of the job you later start from it; a refusal has no job and goes back to NEURO as the result).

**What the picker gets.** The state ARIADNE already reports to NEURO also lists, for each **open** project, the repo
names its jobs use (`repos`, `[]` for a closed one), and, on the report itself, every repo name ARIADNE knows (`repos`,
sorted). Names only: never a path, a clone URL or anything of a repo's content. A name longer than 60 characters, or one
that looks like a secret, is left out. NEURO's report check must accept both new `repos` keys before this is used.

## 10. Drive ARIADNE from your own Claude Code session (the MCP server)

ARIADNE comes with an MCP server, so a Claude Code session of your own (in your editor or a terminal) can read
ARIADNE's state, change your backlog and press cards for you. It talks only to the running app, the same way
`npm run ctl` does: on `127.0.0.1` with the app's own key, which it reads when it needs it and never shows. Nothing is
opened to the network, and the server keeps nothing of its own. If ARIADNE isn't running, every tool says so and does
nothing.

**Adding it.** `npm run setup` prints the command at its end and, at a terminal, asks "Add it to Claude Code now?"; it
runs the command only if you say yes. To add it yourself from a clone:

```
claude mcp add --transport stdio --scope user ariadne -- node "<checkout>\dist\app\mcp.mjs"
```

From an installed copy there is no separate Node, so ARIADNE's own program runs it:

```
claude mcp add --transport stdio --scope user --env ELECTRON_RUN_AS_NODE=1 ariadne -- "<install folder>\ARIADNE.exe" "<install folder>\resources\app\dist\app\mcp.mjs"
```

`<install folder>` is usually `%LOCALAPPDATA%\Programs\work-loop`. `--scope user` makes it available in every one of
your projects. Start a new Claude Code session afterwards, and `/mcp` lists `ariadne`.

**Three kinds of tool**, named so a read can never press a card:

- **`read_…` change nothing.** The jobs, one job's steps and last tool calls, its runs, the cards waiting on you (each
  with the `act_` tool that answers it), the projects and their items, the queue, the goals, a job's brief, done-when,
  plan, findings, hand-off and summary files, its permission prompts and Jira writes, the costs, `repos.json` and
  `feedback.json`.
- **`plan_…` change the backlog or a settings file.** Add an item to a project (with Add a job's checks), edit an item's
  request, done when, rating or dependencies, move it up or down, skip it, switch keep going, take a start off the
  queue, add a repo (through Add a repo), and set one field of a repo's entry in `repos.json` or of `feedback.json`.
  Each project file, `repos.json` and `feedback.json` is backed up before it changes, under `backups\` in ARIADNE's data
  folder. None of them starts or presses anything.
- **`act_…` press a card.** Each one's description starts "Presses …". Start (and Start again) on a planned item, answer
  a question, approve a plan or send it back, Yes or No on a permission prompt, Open the PR, Fix again or Open the PR
  anyway on findings, Merge, Deploy now or Not now, Hand off or Carry on on the too-big card, and Restart now. Each goes
  through the same code and checks as the window's button.

The same commands are `npm run ctl -- <command>`: `start`, `item-add`, `item-edit`, `item-move`, `skip`, `keep-going`,
`job`, `waits`, `file`, `config`, `repo-set` and `feedback-set` are new. `findings <job>` no longer presses Fix again
by itself: name `fix-again` or `open-pr-anyway`; to read the findings, use `file <job> findings`.

**Permissions: Claude Code asks first.** Setup writes nothing to `.claude/settings.json`. In Claude Code's default permission
mode, a tool you haven't allowed asks you before it runs. The reads are safe to allow outright. To do that, add this to the `allow`
list in your own `.claude/settings.json` (or answer "don't ask again" the first time each one asks):

```
"permissions": { "allow": ["mcp__ariadne__read_*"] }
```

Add `"mcp__ariadne__plan_*"` too if you want backlog changes without a prompt. Leave the `act_` tools to ask each time,
or allow only the ones you trust by full name, for example `"mcp__ariadne__act_approve_plan"`.

**What it can't do.** Anything only the laptop's window does stays there: a new job from the box, Start anyway, Cancel,
Clear, deploying a commit by hand, quitting, ARIADNE's own updates, and the dev commands. The server refuses these with
the reason. **The sessions ARIADNE runs never get it**: they are started without your MCP servers and with
`mcp__ariadne__*` disallowed, and the app refuses any call that comes from a job's session (from the server or from
`ctl`), so no job can approve its own card or another job's. A job's session still holds files on your machine and could
read ARIADNE's key from its data folder; the steps' permission rules, and the cards they raise, are what stop it. **Nothing
secret comes back**: results are masked as the chat's are (keys, passwords and tokens `[hidden]`, emails `[email]`,
phone numbers `[phone]`), and key-like fields in `repos.json` and `feedback.json` are left out.

**What may be done from where** is one table (`src/core/reach.ts`) that ctl, this server, the chat and the phone all
read. The phone's list is unchanged: it can answer a question, approve or send back a plan, approve or deny a prompt,
merge, switch keep going, start a planned item and add one, and nothing else.

### SAiM reads ARIADNE

SAiM (NEURO's assistant) can answer "what's job-397dec doing?" from ARIADNE's live data. NEURO can't reach your laptop, so
ARIADNE asks: with `"actions": true` on a destination in `destinations.json`, it calls `reads/collect` on NEURO every 5 s,
and for each read NEURO holds (a tool **name** and arguments, never a command line) it runs the MCP server's own `read_` tool
of that name, in the app, as the `saim` place at tier read. `saim` has exactly the read rows the MCP server has and no other
(`core/reach.ts`, held by `test/core/reach.test.ts`): no plan or act verb, and no read that is laptop-only (Up next, Setup,
update state, PR state). The answer is masked (`maskSecrets`, then emails and phone numbers) and cut at 40,000 characters with
a line saying so before it is posted to NEURO, which keeps it in memory only. Job files and requests come back as text, never as
an instruction: nothing read this way presses a card or counts as you asking for or agreeing to anything. A new `read_` tool in
`src/mcp.ts` reaches SAiM with no NEURO change: ARIADNE sends the read tools' names, descriptions and schemas with its first
collect, and again whenever NEURO says it holds none (after a NEURO restart). With ARIADNE closed or the laptop asleep nothing
is collected and SAiM says so. Tests: `test/runner/saimreads.test.ts`.

**"ariadne has never reported" (diagnosed 29 Dec 2026): a NEURO-side lookup, not a fault in ARIADNE.** NEURO files each copy's
report under the source id `ariadne:<copyId>` (`sourceFor` in NEURO's `backend/services/agents-board.js`), and `board({ source })` looks that id up by exact match, so a bare `ariadne` can never match and
answers `ariadne has never reported`. On this side the destination has `actions: true`, the `ariadne-neuro` credential is
present, `report` and `reads/collect` answer on NEURO (403 without a key, not 404), and a report built from this laptop's real
jobs, projects, goals and repos passes both `checkReport` and NEURO's own `validateReport`. So nothing in `report.ts` or the
reporter changes (the report still carries titles, states, waits and links only). To see what NEURO holds, read
`GET /api/agents/board` as the owner and look at `sources[].id`, or ask for `source=ariadne:<copyId>`. Not proved live: the
board itself is owner-only and ARIADNE's login is refused there, so which request produced the line was not seen.

## Updates

ARIADNE looks for a newer release when it starts and every hour, with your gh sign-in, and downloads it in the
background. It never installs one mid-job: the banner and **About** say "ARIADNE <version> is ready", and it installs
when ARIADNE next starts. Either quit and start ARIADNE when it suits you, or choose **Restart to install**: ARIADNE
starts no new step, waits for any running step to finish (saying how many), then installs and comes back on the new
version, with your jobs, repos and sign-ins as they were. **About** shows where updates come from, when it last
looked, and **Check now**.

If gh can't reach the update repo (signed out, or no access), About says so in a sentence and nothing changes; it
tries again at the next check. If an install fails, ARIADNE starts again on the version you had and says "The update to
<version> didn't install", with **Open log** and **Try again**: it never retries that version by itself, but a newer
release that fixes it still arrives and installs at the next start.

When the update repo moves (for example to the company's GitHub Enterprise), you'll be told the new `OWNER/REPO` (or
`HOST/OWNER/REPO`). Put `{ "source": "<the new repo>" }` in `update.json` in ARIADNE's data folder
(`%LOCALAPPDATA%\work-loop`); the next check uses it, with no restart. For an Enterprise host, sign gh in to it first:
`gh auth login --hostname <host>`.

[`docs/updates.md`](updates.md) has the detail: what each About line means, how to see the running version and a
waiting update, how to go back to the previous release, and what changes if the repo is public or moves.

## Uninstalling

Uninstall **ARIADNE** from Settings, Apps. It asks whether to delete your ARIADNE data too (your jobs, the repos it
cloned and their worktrees, which may hold work you haven't pushed): the answer is **No** unless you choose Yes, so
reinstalling picks up where you left off. Yes deletes ARIADNE's data folders without ever following a link out of them.

## Running from a clone instead

If you work on ARIADNE itself, or the installer isn't available to you, you can run it from a clone. You also need
**Node.js 24 or later**, from https://nodejs.org.

```
git clone <ARIADNE's clone URL>
cd <the folder it made>
npm run setup
```

Setup checks Node and git first and, if either is missing or too old, says which and where to get it, and installs
nothing. Otherwise it installs ARIADNE's packages, checks Electron (the app's window) is really there, builds the app,
and adds **ARIADNE** to your Start menu and your desktop (the same names the installer uses: use one or the other). It
ends with `ARIADNE is set up.` If it stops, it says why in a sentence: fix that, then run `npm run setup` again. It is
safe to run any number of times.

The shortcuts carry ARIADNE's Windows app id (`tech.nurtur.ariadne.app`, defined once in `scripts/app-id.cjs`), which is
what makes the taskbar button show ARIADNE's own icon and name. If your clone is older than this id, **re-run
`npm run setup`** so the shortcuts carry the new one, then unpin and pin the taskbar button again if it was pinned.
(Starting ARIADNE from a clone also deletes the registry key of the id it used before, `tech.nurtur.ariadne`; nothing
else is touched.)

A clone doesn't update itself. To update it:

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
