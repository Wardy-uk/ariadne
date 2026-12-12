# Phase plan: ARIADNE build jobs (deploys, projects, phase 2)

From `Projects/DevOps Work Loop/ARIADNE — build jobs (deploy, projects, phase 2).md`, imported as written. Gaps filled:
the C requests' "(Context line.)" is written out; each lane's order is `dependsOn`, plus C5 on C3, C7 on C6 and C9 on
C8 as the note says.

| Id | Repo | Depends on | Asks first | Note |
|---|---|---|---|---|
| A1 | neuro | | | |
| B1 | ariadne | | | done: started by hand and merged before this plan |
| B2 | ariadne | B1 | | done: started by hand and merged before this plan (it is this planning job) |
| A2 | ariadne | B2 | | |
| C1 | ariadne | A2 | | |
| B3 | ariadne | C1 | | |
| add-nova | NOVA | | | Add a repo: NOVA isn't in repos.json |
| C0 | NOVA | add-nova | decision 3: where NOVA PRs go | |
| C2 | NOVA | C0 | | |
| C3 | NOVA | C2 | | |
| C4 | NOVA | C3 | decisions 1 (which three pilot) and 2 (new page or tab) | |
| C5 | ariadne | B3, C3 | | |
| C6 | NOVA | C4 | | |
| C7 | ariadne | C5, C6 | | |
| C8 | NOVA | C6 | | |
| C9 | ariadne | C7, C8 | | |

Unsure: the note gives no done-when for adding NOVA; its setup line (business repo, trunk `nova-codex`, setup `npm ci`)
is the add-repo step's request.

```json
{
  "goal": "ARIADNE builds the rest of itself: deploys after merge, multi-phase projects, and phase 2, NOVA's team board",
  "phase": {
    "name": "Build jobs: deploys, projects, phase 2",
    "jobs": [
      {
        "id": "A1",
        "request": "Add `scripts/deploy.sh <sha>`, which deploys one commit end to end, following CLAUDE.md \"One way to ship\" and the pi5-deployment memory note. Steps: refuse unless `<sha>` is on `origin/live`; fast-forward local `live` to it (ff-only; stop if local `live` has commits of its own); `git push pi5:/mnt/data/nuero <sha>:refs/remotes/laptop/main`; on pi5 `git merge --ff-only laptop/main` and confirm with `git log --oneline -1` on the Pi, never the pull's own output; then rebuild only what changed between pi5's old commit and `<sha>`: `frontend/` → `npm run build` on pi5 (Node 22 PATH); `vesta/` → build on the laptop (`npm install`, `npx vite build`, abort on failure), zip with Python `zipfile` and `/` separators, upload to the VESTA Netlify site, check a script asset returns 200; backend runtime code → `pm2 restart neuro-backend --update-env` with Node 22 on PATH. Check Netlify built `<sha>` for neuro.nickward.co.uk (`/version.json`). Never pipe a deploy step to head or tail. Print one line per step and stop at the first failure. Read the Netlify token from `%APPDATA%/netlify/Config/config.json` and never print it.",
        "repo": "neuro",
        "dependsOn": [],
        "doneWhen": "`bash scripts/deploy.sh <sha> --dry-run` prints each step it would take for a real recent commit; a test covers the \"what changed\" decision (frontend only, vesta only, backend, docs only → nothing); quick-test passes."
      },
      {
        "id": "B1",
        "request": "Add projects, so a multi-phase build runs as many small jobs. A project has a name, a goal, and phases; each phase is a list of planned jobs, each with its request text, its repo, the planned jobs it depends on, and its done-when. Store projects in the app's data folder. On the board, a project's jobs are grouped, with its progress (planned / running / merged per phase). A planned job whose dependencies have all merged is **offered** (Start / Skip), the same way Up next offers a ticket. A planned job can't start before its dependencies merge, unless Nick chooses \"Start anyway\". Each project has a **\"keep going\"** switch, off by default, that only Nick turns on (Nick, 12 Dec 2026). When it's on, ARIADNE starts an offered job by itself, at most one job per repo at a time. Every gate stays Nick's: plan approval, merging PRs, Jira writes, database changes and deploy cards. When it's off, jobs are only offered. Add `ctl project <name>`, which lists its jobs and their states.",
        "repo": "ariadne",
        "dependsOn": [],
        "doneWhen": "a test project with three planned jobs (B depends on A, C independent) offers A and C, offers B only after A's PR is marked merged, and shows the right progress; with \"keep going\" on, A and C start by themselves (C and A on different repos run together; two on one repo run one after the other), and B starts once A is merged; tests pass.",
        "done": "started by hand and merged before this plan, as the note says"
      },
      {
        "id": "B2",
        "request": "Add \"Plan a phase\" to the box: given a project and a brief (a file path, such as a vault note), a planning job writes the phase's planned jobs (request, repo, depends-on, done-when) into `plan.md` in the format B1 stores. If the brief already lists jobs with those fields (like `Projects/DevOps Work Loop/ARIADNE — build jobs (deploy, projects, phase 2).md`), import them as written and only fill gaps. If it's a plain brief (like the Phase 3 handoff), cut it into job-sized pieces: one reviewable PR, roughly one slice each. Decisions the brief leaves to Nick become questions attached to the job that needs them, asked when that job is reached, not all at the start. A job whose repo isn't in repos.json gets an Add a repo step first. Nick reviews the list at a gate, like the plan gate: approve, or send it back with a note. On approve, the planned jobs are added to the project, offered (or started, with \"keep going\") as their dependencies allow. Planning reads; it doesn't change any repo.",
        "repo": "ariadne",
        "dependsOn": ["B1"],
        "doneWhen": "a planning run imports the ARIADNE build-jobs note into a plan B1 accepts, with its three NOVA decisions attached to the right jobs; a run on a small plain brief cuts it into jobs; the gate's approve and send-back both work; tests pass.",
        "done": "started by hand and merged before this plan, as the note says: this planning job is B2's"
      },
      {
        "id": "A2",
        "request": "When Nick merges a job's PR, ARIADNE should finish the job's delivery. Add to repos.json, per repo: `deploy` (a command, with `<sha>` filled in, e.g. neuro's `bash scripts/deploy.sh <sha>`) and `deployAfterMerge`: `auto`, `card` or `off`. Watch a job's PR. When it's merged, fast-forward the local checkout's trunk to the merge commit if that's clean (ff-only; otherwise say so on the card and leave it), then run `deploy`: straight away for `auto`, after a Yes on a card (\"Deploy <sha> of <repo>?\") for `card`. Show the deploy's output and result on the job screen; a failed deploy waits on Nick. Set neuro to `auto` (Nick's standing rule: finished neuro work is deployed without asking) and every business repo to `card` by default. Deploy commands run as app code, not as step commands, so the step permission rules don't apply to them.",
        "repo": "ariadne",
        "dependsOn": ["B2"],
        "doneWhen": "a test job whose PR is marked merged triggers the fast-forward and the deploy for `auto`, raises the card for `card`, and does nothing for `off`; a failing deploy shows its output and waits; tests pass."
      },
      {
        "id": "C1",
        "request": "Context: read the Phase 2 handoff at `C:\\Users\\NickW\\Documents\\Nicks knowledge base\\Projects\\DevOps Work Loop\\Phase 2 handoff — NOVA team board.md`, especially its rules (Azure SQL safety, no Jira writes from NOVA, deploy only by NOVA's process with Nick's OK). Today `waitsOnYou(job)` in `src/core/job.ts` is true when `job.waiting !== null`, when an approval is pending, or when the card is Stopped. A question sent to a colleague (coming in C7) must not show in Nick's Waiting on you. Add a separate field for a colleague question (who, what, when asked), its own badge on the card, and keep it out of `waitsOnYou`. No sending yet: just the model, the badge and the rule.",
        "repo": "ariadne",
        "dependsOn": ["A2"],
        "doneWhen": "a test shows a job waiting on a colleague doesn't count as waiting on you, and shows the badge; tests pass."
      },
      {
        "id": "B3",
        "request": "When every planned job in a project's phase has merged, show a checkpoint card: \"Phase <n> is done. Plan phase <n+1>?\". On Yes, a job rewrites the next phase's brief from what this phase taught (what changed, what proved wrong, what's left), and Nick sees the rewritten brief at a gate before B2 plans its jobs. On \"Not yet\", the project waits. A project's last phase ends with a short summary card instead.",
        "repo": "ariadne",
        "dependsOn": ["C1"],
        "doneWhen": "a test project whose phase-1 jobs are all marked merged shows the checkpoint; Yes leads to a rewritten-brief gate, then to planning; tests pass."
      },
      {
        "id": "add-nova",
        "kind": "add-repo",
        "request": "Add NOVA as a business repo, trunk `nova-codex`, setup `npm ci`, check `npm run build`, plus `npm test` once C0 adds it.",
        "repo": "NOVA",
        "cloneUrl": "https://github.com/Wardy-uk/NOVA.git",
        "dependsOn": [],
        "doneWhen": "NOVA is in repos.json"
      },
      {
        "id": "C0",
        "request": "Context: read the Phase 2 handoff at `C:\\Users\\NickW\\Documents\\Nicks knowledge base\\Projects\\DevOps Work Loop\\Phase 2 handoff — NOVA team board.md`, especially its rules (Azure SQL safety, no Jira writes from NOVA, deploy only by NOVA's process with Nick's OK). NOVA has no test script, so reviews can only check that it builds. Add a minimal test runner (vitest or node's own runner, whichever fits the server's TypeScript setup with least change), an `npm test` script, and one real test for an existing pure function in the server, as the pattern later jobs follow. No database or network in tests.",
        "repo": "NOVA",
        "dependsOn": ["add-nova"],
        "doneWhen": "`npm test` runs and passes, and `npm run build` still passes.",
        "questions": [
          "Where do NOVA job PRs go? NOVA deploys from `nova-codex` on the `azdo` remote (TFS), and `origin` is GitHub `Wardy-uk/NOVA`. Suggested: jobs open PRs on GitHub into `nova-codex`; after Nick merges, the deploy step (A2) pushes the same commit to `azdo`. Azure DevOps PRs are untested in ARIADNE."
        ]
      },
      {
        "id": "C2",
        "request": "Context: read the Phase 2 handoff at `C:\\Users\\NickW\\Documents\\Nicks knowledge base\\Projects\\DevOps Work Loop\\Phase 2 handoff — NOVA team board.md`, especially its rules (Azure SQL safety, no Jira writes from NOVA, deploy only by NOVA's process with Nick's OK). Write the migration for four NOVA-owned tables: `dev_jobs`, `dev_job_events` (append-only stage changes), `dev_job_questions` (from, to, asked, answered) and `dev_repos` (product → repo). Base them on ARIADNE's job model (its `src/core/job.ts`; the repo is Wardy-uk/ariadne, local `C:\\Users\\NickW\\Claude\\work-loop`). Writes happen only on stage changes and questions, never per tool call: the database is S0 with no headroom, so add only the indexes the board needs. Write the migration and its rollback, following how NOVA adds tables today. **Don't apply it.** Applying it is Nick's step, with the database name read back to him.",
        "repo": "NOVA",
        "dependsOn": ["C0"],
        "doneWhen": "the migration and rollback files exist and follow NOVA's pattern, a test checks the SQL parses or is built as expected, and the build passes."
      },
      {
        "id": "C3",
        "request": "Context: read the Phase 2 handoff at `C:\\Users\\NickW\\Documents\\Nicks knowledge base\\Projects\\DevOps Work Loop\\Phase 2 handoff — NOVA team board.md`, especially its rules (Azure SQL safety, no Jira writes from NOVA, deploy only by NOVA's process with Nick's OK). Add `/api/dev-jobs` in NOVA's `createXxxRoutes(deps)` pattern, behind Entra SSO, so each ARIADNE app signs in as its engineer and every row has a real owner. Routes: report a job and its stage changes, ask a question, answer a question, list jobs for the board, list questions for a person. Reject writes that aren't a stage change or a question. Don't assume the AAP01 server; NOVA is moving to Azure Web Apps.",
        "repo": "NOVA",
        "dependsOn": ["C2"],
        "doneWhen": "route tests with a fake database cover each route, ownership and the rejection rule; the build passes. (Needs C2's tables applied for a live check, which is Nick's step.)"
      },
      {
        "id": "C4",
        "request": "Context: read the Phase 2 handoff at `C:\\Users\\NickW\\Documents\\Nicks knowledge base\\Projects\\DevOps Work Loop\\Phase 2 handoff — NOVA team board.md`, especially its rules (Azure SQL safety, no Jira writes from NOVA, deploy only by NOVA's process with Nick's OK). Add the team board, as a new page or a tab per Nick's decision, laid out like the mock-up's third screen (https://claude.ai/artifact/7Vw93j6nqnAzjLGoBGSXMv). Columns are stages, lanes are the threes. A card shows the engineer, the ND key, a short summary, time in stage, badges (waiting on you, waiting on a colleague), the job's seat usage so far, and Related when it shares a linked key with another job. It reads `/api/dev-jobs`. It never starts or steers an agent.",
        "repo": "NOVA",
        "dependsOn": ["C3"],
        "doneWhen": "the page renders the right columns, lanes and cards from fake data in a test, and the build passes.",
        "questions": [
          "Which three pilot it? (Needed before C4's lanes are final; the pilot is after C9.)",
          "The board: a new NOVA page, or a tab on an existing DevOps page?"
        ]
      },
      {
        "id": "C5",
        "request": "Context: read the Phase 2 handoff at `C:\\Users\\NickW\\Documents\\Nicks knowledge base\\Projects\\DevOps Work Loop\\Phase 2 handoff — NOVA team board.md`, especially its rules (Azure SQL safety, no Jira writes from NOVA, deploy only by NOVA's process with Nick's OK). Send each job's stage changes, questions and seat usage to NOVA's `/api/dev-jobs` (C3), signed in as the engineer. If NOVA is down or slow, queue the updates on disk and keep working; send the queue in order when NOVA is back. Never send per tool call. Add the NOVA address to the app's settings; with none set, sync is off.",
        "repo": "ariadne",
        "dependsOn": ["B3", "C3"],
        "doneWhen": "tests with a fake NOVA cover sending, queueing while it's down, replaying in order, and off-with-no-address; tests pass."
      },
      {
        "id": "C6",
        "request": "Context: read the Phase 2 handoff at `C:\\Users\\NickW\\Documents\\Nicks knowledge base\\Projects\\DevOps Work Loop\\Phase 2 handoff — NOVA team board.md`, especially its rules (Azure SQL safety, no Jira writes from NOVA, deploy only by NOVA's process with Nick's OK). Let a question be addressed to a named colleague, to the Customer Care owner of the job's NT ticket, or to Nick. Show a person's open questions in NOVA, where they can answer; the answer is stored for the asking job to collect. Uses C3's question routes.",
        "repo": "NOVA",
        "dependsOn": ["C4"],
        "doneWhen": "tests cover addressing each kind of person, listing, answering, and the asking job collecting the answer; the build passes."
      },
      {
        "id": "C7",
        "request": "Context: read the Phase 2 handoff at `C:\\Users\\NickW\\Documents\\Nicks knowledge base\\Projects\\DevOps Work Loop\\Phase 2 handoff — NOVA team board.md`, especially its rules (Azure SQL safety, no Jira writes from NOVA, deploy only by NOVA's process with Nick's OK). A step or Nick can send a job's question to a colleague through NOVA (C6). The job then shows \"waiting on <name>\" (C1's field and badge, not Waiting on you). Incoming questions for Nick show in his app; answering one sends it back through NOVA. When an answer arrives for one of Nick's jobs, the job resumes with it, the same way an answer on the card does.",
        "repo": "ariadne",
        "dependsOn": ["C5", "C6"],
        "doneWhen": "tests with a fake NOVA cover sending, the waiting-on-colleague state, receiving an answer and resuming, and answering an incoming question; tests pass."
      },
      {
        "id": "C8",
        "request": "Context: read the Phase 2 handoff at `C:\\Users\\NickW\\Documents\\Nicks knowledge base\\Projects\\DevOps Work Loop\\Phase 2 handoff — NOVA team board.md`, especially its rules (Azure SQL safety, no Jira writes from NOVA, deploy only by NOVA's process with Nick's OK). Expose `dev_repos` (product → repo, with clone URL and trunk) through `/api/dev-jobs/repos`: list, add, change. Changing it needs a signed-in engineer.",
        "repo": "NOVA",
        "dependsOn": ["C6"],
        "doneWhen": "route tests cover list, add and change; the build passes."
      },
      {
        "id": "C9",
        "request": "Context: read the Phase 2 handoff at `C:\\Users\\NickW\\Documents\\Nicks knowledge base\\Projects\\DevOps Work Loop\\Phase 2 handoff — NOVA team board.md`, especially its rules (Azure SQL safety, no Jira writes from NOVA, deploy only by NOVA's process with Nick's OK). When a ticket's product maps to a repo in NOVA's registry (C8), use it, and offer Add a repo with the clone URL filled in if it isn't cloned. Fall back to the local products in repos.json when NOVA is unreachable. \"Remember: <product> is in this repo\" now also offers to save it to the registry.",
        "repo": "ariadne",
        "dependsOn": ["C7", "C8"],
        "doneWhen": "tests with a fake NOVA cover a registry hit, a hit for an uncloned repo, and the fallback; tests pass."
      }
    ]
  }
}
```
