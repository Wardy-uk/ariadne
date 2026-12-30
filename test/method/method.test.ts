// The method plugin's contract with the app: a skill for every step the app runs, and the lines and files the app
// reads back. A change to a skill that drops one of these breaks the job, not just the wording.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ESCALATION_FIELDS } from '../../src/core/triage.js';
import { METHOD_DIR, METHOD_PLUGIN, skillFile } from '../../src/runner/prompts.js';

const STEPS = ['understand', 'plan', 'build', 'fix', 'review', 'recheck', 'plan-phase', 'update'] as const;
const skill = (step: (typeof STEPS)[number]): string => readFileSync(skillFile(METHOD_DIR, step), 'utf8');

describe('the method plugin', () => {
  it('is named as the app calls it, with a skill named for each step', () => {
    const manifest = JSON.parse(readFileSync(join(METHOD_DIR, '.claude-plugin', 'plugin.json'), 'utf8')) as { name: string };
    expect(manifest.name).toBe(METHOD_PLUGIN);
    for (const step of STEPS) expect(skill(step)).toMatch(new RegExp(`^---\r?\nname: ${step}\r?\ndescription: .+`));
  });

  it('tells every step how to ask, to read with the file tools, and never to push', () => {
    for (const step of STEPS) {
      expect(skill(step)).toContain('`.work-loop/question.md`');
      expect(skill(step)).toContain("Don't push");
      expect(skill(step)).toContain('Read files with the Read, Grep and Glob tools. Never read through the shell');
      expect(skill(step)).toContain('Run every command from there, without `cd`');
      expect(skill(step)).toContain('never delete it yourself');
    }
  });

  it('keeps every step inside its worktree, and has it undo a temporary edit from its own copy', () => {
    // job-c2a323's build step built in a temp folder with junctions into the main checkout, then tried to undo a
    // temporary edit with git checkout, which would have thrown away its uncommitted fix in the same file.
    for (const step of STEPS) {
      expect(skill(step)).toContain('Work only inside this worktree.');
      expect(skill(step)).toContain('`.work-loop/tmp/`');
      expect(skill(step)).toContain('put back your own copy of the file');
    }
  });

  it('has every step write friction.md, or none, naming files and steps and never code or file contents', () => {
    for (const step of STEPS) {
      const flat = skill(step).replace(/\s+/g, ' ');
      expect(flat, step).toContain('write `.work-loop/friction.md`');
      expect(flat, step).toContain('approval cards you kept hitting, parts of the brief that were unclear, and anything you had to work around');
      expect(flat, step).toContain('Name files, commands and steps only: never paste code, file contents, ticket text or customer details');
      expect(flat, step).toContain('Write `none` if there was nothing.');
    }
    expect(readFileSync(join(METHOD_DIR, 'README.md'), 'utf8')).toContain('| `friction.md` | every step');
  });

  it('lets understand end a job that does not belong, through stop.md', () => {
    expect(skill('understand')).toContain('`.work-loop/stop.md`');
    expect(skill('understand')).toContain("**If the request doesn't belong in this repo**");
  });

  it('sizes the brief, done-when.md and the plan to the change', () => {
    expect(skill('understand')).toContain('Size what you write to the change.');
    expect(skill('understand')).toContain('only the edge cases this change could plausibly get wrong');
    expect(skill('plan')).toContain('sized to the change: a one-file fix is a few lines');
  });

  it('has understand write the brief with its Visible change line, and done-when.md', () => {
    expect(skill('understand')).toContain('`Visible change: yes`');
    expect(skill('understand')).toContain('`Visible change: no`');
    expect(skill('understand')).toContain('`.work-loop/done-when.md`');
    expect(skill('plan')).toContain('`.work-loop/plan.md`');
  });

  it('has understand start the brief with the Title and Summary lines the card shows', () => {
    // parseTitle (src/runner/handover.ts) reads these; the card shows the title instead of the whole request.
    expect(skill('understand')).toContain('`Title: <what the job does, under 60 characters>`');
    expect(skill('understand')).toContain('`Summary: <one line');
  });

  it('has reviewers end findings.md with the open count, and prove findings with tests in their own copy', () => {
    for (const step of ['review', 'recheck'] as const) {
      expect(skill(step)).toContain('`Open findings: N`');
      expect(skill(step)).toContain("Don't change the code under review. You may add tests.");
      expect(skill(step)).toContain("Don't run ad hoc");
    }
    expect(skill('review')).toContain('A finding comes with a failing test wherever it can.');
    expect(skill('review')).toContain("`done-when.md` is sized to the change, and it isn't the whole of the review.");
  });

  it('has the fix add each finding\'s test to the branch, and leave clearing to a reviewer', () => {
    expect(skill('fix')).toContain('add the test to this branch');
    expect(skill('fix')).toContain('Never mark a finding cleared');
  });

  it('has the fix start fresh, reading the findings, done-when, plan and diff first', () => {
    const fix = skill('fix');
    expect(fix).toContain('You start in a new session, with no memory of the build');
    expect(fix).not.toContain('back after the independent review');
    const first = fix.slice(fix.indexOf('1. Read first'));
    for (const name of ['`.work-loop/findings.md`', '`.work-loop/done-when.md`', '`.work-loop/plan.md`', '`git diff <base commit>`']) {
      expect(first).toContain(name);
    }
  });

  it('writes what the PR is built from: the title and summary, the finding headings and the test line', () => {
    expect(skill('build')).toContain("Its first line is `# <the PR's title>`, under 70 characters");
    expect(skill('fix')).toContain('update `.work-loop/summary.md`');
    // The app reads `## N. <what> (open|cleared)` and the last `Tests:` line (src/runner/pr.ts).
    expect(skill('review')).toContain('## 1. <what is wrong, in one line> (open)');
    expect(skill('recheck')).toContain('`(cleared)` or `(open)` in its heading');
    for (const step of ['review', 'recheck'] as const) {
      expect(skill(step)).toContain('`Tests: <the command> <its result>`');
      expect(skill(step)).toContain('A test that also fails on the base commit was already failing');
      expect(skill(step)).toContain('`testFile` command');
    }
  });
});

describe('planning a phase', () => {
  const text = (): string => skill('plan-phase');

  it('imports a brief that already lists its jobs as written, and only fills gaps', () => {
    expect(text()).toMatch(/import them as\s+written and only fill gaps/);
    expect(text()).toContain('word for word');
  });

  it('cuts a plain brief into jobs of one reviewable PR, roughly one slice each', () => {
    expect(text()).toContain('cut it into job-sized pieces: one reviewable PR, roughly one slice each');
  });

  it("puts each decision left to the engineer on the job that needs it, an add-repo step before an unknown repo's jobs, and done jobs as done", () => {
    expect(text()).toMatch(/become `questions` on the first job that needs the answer, never on\s+an earlier one and never all at the start/);
    expect(text()).toContain('gets an add-repo step before its jobs');
    expect(text()).toContain('`"done": "<why, in a few words>"`');
  });

  it('changes no repo, and writes plan.md with exactly one json block in the shape the app reads', async () => {
    expect(text()).toContain('Planning reads; it changes no repo.');
    expect(text()).toContain('Write `.work-loop/plan.md`');
    expect(text()).toContain('exactly one ```json block');
    // The skill's own example is a plan the app accepts.
    const { parsePhasePlan } = await import('../../src/runner/projects.js');
    const example = /```json\r?\n[\s\S]*?\r?\n\s*```/.exec(text())?.[0] ?? '';
    const asPlan = example.replace(/^ {3}/gm, '');
    expect(parsePhasePlan(asPlan, null, [{ name: 'neuro', path: 'C:/r/neuro' }])).toMatchObject({ phase: { name: "the phase's name" } });
  });

  it("is in the README's contract, with the json block it must hold", () => {
    const readme = readFileSync(join(METHOD_DIR, 'README.md'), 'utf8');
    expect(readme).toMatch(/\| `plan\.md` \| plan-phase \| exactly one .*json.* block/);
    expect(readme).toContain('`moscow` (must, should, could or wont');
  });

  it('writes dependsOn only for a real need, a moscow rating for every job, and its preferred order as list position (check 12)', async () => {
    const flat = text().replace(/\s+/g, ' ');
    // A real need only, never a lane's order.
    expect(flat).toContain("**`dependsOn` is for a real need only**: the job can't be built, or would be wrong, before the other merges");
    expect(flat).toContain('Never use `dependsOn` only to keep jobs one after another: that is what list position is for');
    expect(flat).not.toMatch(/turn a lane's order into `dependsOn`/);
    expect(flat).toContain("put a lane's order in list position");
    expect(flat).toContain('A lane\'s order is not a dependency');
    // A rating for every job, from the brief.
    expect(flat).toContain("**Give every job a `moscow` rating**: `must`, `should`, `could` or `wont`, from the brief's own priorities");
    expect(flat).toContain('rate it `should`');
    // The preferred order is the list's order.
    expect(flat).toContain('List them in your preferred order: list position is the order');
    // The example rates every job, and the app reads the ratings from it.
    const { parsePhasePlan } = await import('../../src/runner/projects.js');
    const example = (/```json\r?\n[\s\S]*?\r?\n\s*```/.exec(text())?.[0] ?? '').replace(/^ {3}/gm, '');
    const jobs = [...example.matchAll(/^\s*\{ "id"/gm)];
    expect(jobs.length).toBeGreaterThan(0);
    expect([...example.matchAll(/"moscow": "(must|should|could|wont)"/g)]).toHaveLength(jobs.length);
    const plan = parsePhasePlan(example, null, [{ name: 'neuro', path: 'C:/r/neuro' }]);
    if (typeof plan === 'string') throw new Error(plan);
    expect(plan.phase.jobs.map((j) => j.moscow)).toEqual(['must', 'should', 'must', 'could', 'should']);
  });
});

describe('Bring up to date', () => {
  /** The skill's text with its line wraps taken out. */
  const flat = (): string => skill('update').replace(/\s+/g, ' ');

  it('finishes the merge the app started, keeping both sides, tests and commits it, and writes update.md', () => {
    const text = flat();
    expect(text).toContain('the app fetched the trunk and began merging it');
    expect(text).toContain("Resolve the conflicts keeping both sides' intent");
    expect(text).toContain("Run the repo's typecheck and test commands from the context");
    expect(text).toContain('Commit the merge with `git commit --no-edit`');
    expect(text).toContain('Write `.work-loop/update.md`');
    expect(text).toContain('one entry per conflicted file, its path and how you resolved it');
  });

  it("asks, and doesn't push, when it can't settle a conflict or the checks fail", () => {
    const text = flat();
    expect(text).toContain("If you can't resolve a conflict with confidence");
    expect(text).toContain('or the tests or typecheck fail after the merge');
    expect(text).toContain("Don't commit a merge you aren't sure of. Nothing is pushed until the merge is committed.");
    expect(text).toContain('Never push');
    expect(text).toContain('Never merge again, rebase, or run `git merge --abort`');
  });

  it('is in the README table the app reads by', () => {
    expect(readFileSync(join(METHOD_DIR, 'README.md'), 'utf8')).toContain('| `update.md` | update (Bring up to date) |');
  });
});

describe('reading a ticket in understand', () => {
  it('reads by named fields, never an NT description, at most 8 comments, and the links', () => {
    const text = skill('understand');
    const gets = text.match(/`twg jira workitem get [^`]+`/g) ?? [];
    expect(gets).toHaveLength(2);
    for (const g of gets) expect(g).toMatch(/--fields \S*issuelinks/);
    expect(gets.find((g) => g.includes('<NT-KEY>'))).not.toContain('description');
    expect(text).toContain('--first 8 --order-by=-created');
    expect(text).toContain('Never fetch the same ticket twice.');
    expect(text).toContain('no pipe, nothing joined to it');
    expect(text).toContain('`twg jira workitem comment query --issue-id <KEY>');
  });
});

describe('the ticket reads understand names', () => {
  it('are each one the app lets through without a card, as written', async () => {
    const { isTicketRead } = await import('../../src/runner/approvals.js');
    const reads = (skill('understand').match(/`twg [^`]+`/g) ?? []).map((c) => c.slice(1, -1).replace('<NT-KEY>', 'NT-12').replace('<KEY>', 'ND-905').replace('<words>', 'report email'));
    expect(reads).toHaveLength(4);
    for (const command of reads) expect(isTicketRead('Bash', { command }), command).toBe(true);
  });
});

describe('the GitHub searches understand names', () => {
  it('are each one the app lets through without a card, as written, in both orgs', async () => {
    const { isGitHubSearch, GITHUB_ORGS } = await import('../../src/runner/approvals.js');
    const text = skill('understand');
    const searches = (text.match(/`gh search [^`]+`/g) ?? []).map((c) => c.slice(1, -1).replace('<words>', 'leadpro-admin'));
    expect(searches).toHaveLength(2);
    for (const command of searches) {
      expect(isGitHubSearch('Bash', { command }), command).toBe(true);
      for (const org of GITHUB_ORGS) expect(command).toContain(`--owner ${org}`);
    }
    expect(searches.some((c) => c.startsWith('gh search code '))).toBe(true);
    expect(searches.some((c) => c.startsWith('gh search repos '))).toBe(true);
  });

  it("puts a match in a repo that isn't listed into found.md as its clone URL", () => {
    expect(skill('understand')).toContain("A match in a repo that isn't in the list goes into found.md as `Repo: <its clone URL>`");
    expect(skill('understand')).toContain('`https://github.com/<org>/<repo>.git`');
  });
});

describe('an investigation in understand', () => {
  it('ends with found.md, stop.md or a question, and writes no brief', () => {
    const text = skill('understand');
    expect(text).toContain('## If the job is an investigation');
    expect(text).toContain('`Repo: <its name from the list, or its clone URL if it isn');
    expect(text).toContain('`Why: <one line');
    expect(text).toContain("Don't write `brief.md` or `done-when.md`");
  });
});

describe('a ticket triage in understand', () => {
  const text = skill('understand');
  const section = text.slice(text.indexOf('## If the job is a triage'));

  it('has its own section after the multi-repo one, so the single-repo text before it is unchanged', () => {
    expect(text).toContain('## If the job is a triage');
    expect(text.indexOf('## If the job is a triage')).toBeGreaterThan(text.indexOf('## If the job spans several repos'));
    expect(text.indexOf('## If the job is a triage')).toBeGreaterThan(text.indexOf('## Repos'));
  });

  it('names the six verdicts, verdict.md and its format, and the cheap checks in order', () => {
    for (const v of ['`close`', '`reply`', '`support fix`', '`code fix`', '`escalate`', '`need information`']) expect(section).toContain(v);
    for (const word of ['verdict.md', 'Verdict:', 'Confidence:', 'Cheap check:', 'Next step:', '## Evidence', '## Steps', '## Check it worked', '## Draft reply', '## Question', 'Ask:']) {
      expect(section).toContain(word);
    }
    const order = ['Already fixed', 'Duplicate', 'Part of a linked cluster', 'Waiting on someone'].map((w) => section.indexOf(w));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('says change nothing, send nothing, and write exactly one result file', () => {
    expect(section).toContain('Change nothing and send nothing');
    expect(section).toContain('exactly one file');
    expect(section).toMatch(/draft for a person to send/);
  });

  it('is in the README table', () => {
    expect(readFileSync(join(METHOD_DIR, 'README.md'), 'utf8')).toMatch(/\| `verdict\.md` \| understand/);
  });

  it('names all seven escalation headings, in the skill and the README, and never claims a colleague agreed', () => {
    const readme = readFileSync(join(METHOD_DIR, 'README.md'), 'utf8');
    for (const field of ESCALATION_FIELDS) {
      const heading = `## ${field.label}`;
      expect(section, `the skill names ${heading}`).toContain(`\`${heading}\``);
      expect(readme, `the README names ${heading}`).toContain(`\`${heading}\``);
      // The headings the skill gives are the ones the parser reads.
      expect(field.label.toLowerCase()).toBe(field.heading);
    }
    expect(section).toMatch(/Never claim a colleague has agreed/);
    expect(section).toMatch(/never move the ticket, change its tier or write any of these fields to Jira/i);
    expect(readme).toMatch(/never claims a Tier 2 colleague agreed/);
  });
});

describe('triage: the three outcomes and the size limits', () => {
  const readme = readFileSync(join(METHOD_DIR, 'README.md'), 'utf8');

  it('understand names the three outcomes, their files and the brief lines the plan card shows', () => {
    const text = skill('understand');
    for (const word of ['finding.md', 'handoff.md', '`Outcome:', '`Why:', '## Files']) expect(text).toContain(word);
    expect(text).toMatch(/hand off/i);
  });

  it('understand names every limit', () => {
    const text = skill('understand');
    expect(text).toMatch(/5 files/);
    expect(text).toMatch(/200/);
    expect(text).toMatch(/migration|schema/i);
    expect(text).toMatch(/more than one repo/i);
  });

  it('plan lists its files for the size check, and build and fix stay inside the limits', () => {
    expect(skill('plan')).toContain('## Files');
    for (const step of ['build', 'fix'] as const) expect(skill(step)).toMatch(/limit/i);
  });

  it('build and fix say the limit does not apply once the context says the engineer carried on, and keep their guardrails', () => {
    for (const step of ['build', 'fix'] as const) {
      const text = skill(step).replace(/\s+/g, ' ');
      expect(text, step).toMatch(/unless the context says the engineer has carried on past the limit, in which case it does not apply/i);
      expect(text, step).toMatch(/never split the work or leave pieces out/i);
    }
    const fix = skill('fix').replace(/\s+/g, ' ');
    expect(fix).toMatch(/fix the findings and nothing else/i);
    expect(fix).toMatch(/no refactoring of adjacent code/i);
    // The Builder: note is still how a job that never carried on is stopped.
    expect(fix).toContain('starting `Builder:`');
  });

  it('the README lists finding.md and handoff.md and what the briefs and plans carry', () => {
    for (const row of ['`finding.md`', '`handoff.md`', '`Outcome`', '## Files']) expect(readme).toContain(row);
  });

  it('no skill tells a step to connect to a database or hold a credential for one', () => {
    for (const step of ['understand', 'plan', 'build', 'fix'] as const) {
      expect(skill(step)).not.toMatch(/connection string|sqlcmd|Invoke-Sqlcmd/i);
    }
  });
});

describe('data requests: live data is SQL for a person to run (check 11)', () => {
  const readme = readFileSync(join(METHOD_DIR, 'README.md'), 'utf8');

  it('understand, build and fix tell the step to write data-request.md, end its turn, and never connect to a database', () => {
    for (const step of ['understand', 'build', 'fix'] as const) {
      const text = skill(step).replace(/\s+/g, ' ');
      expect(text, step).toContain('.work-loop/data-request.md');
      expect(text, step).toMatch(/never connect to a database/);
      expect(text, step).toMatch(/end your turn at once/);
      expect(text, step).toContain('-- expected: N');
      expect(text, step).toMatch(/live data/);
    }
  });

  it('no reviewer is told it may ask for data, so a review stays independent of live data', () => {
    for (const step of ['review', 'recheck'] as const) expect(skill(step)).not.toContain('data-request.md');
  });

  it('the README holds the contract: the lines, both kinds, the guards file, what is masked and capped', () => {
    for (const word of ['`data-request.md`', '`Database: <name>`', '`Kind: read`', '`Why:', 'SELECT only', '`-- expected: N`', 'BEGIN TRAN', '@@ROWCOUNT', 'ROLLBACK', 'COMMIT', 'data-guards.json', 'neverQuery', '200 lines and 50 KB', 'masked', 'I ran this', 'ARIADNE never touches a database']) {
      expect(readme, word).toContain(word);
    }
  });
});

describe('a job that needs Nick\'s approval ends by asking (the finding\'s questions, one at a time)', () => {
  const readme = readFileSync(join(METHOD_DIR, 'README.md'), 'utf8').replace(/\s+/g, ' ');
  const understand = skill('understand').replace(/\s+/g, ' ');
  const plan = skill('plan').replace(/\s+/g, ' ');

  it('understand tells the step to end with a `## Questions for Nick` section, each question with its Recommended answer', () => {
    expect(understand).toContain('**A job that needs Nick\'s approval ends by asking.**');
    expect(understand).toContain('`## Questions for Nick`');
    expect(understand).toContain('`Recommended: <a concrete answer');
    expect(understand).toMatch(/done-when is the approval itself, make it the first question/);
    expect(understand).toMatch(/exact heading/);
  });

  it('understand forbids the old way: prose in a suggested reply, an answer written for the engineer, or marking it approved', () => {
    expect(understand).toMatch(/Never write the questions as prose in `## Suggested reply`/);
    expect(understand).toMatch(/never write an answer for the engineer/);
    expect(understand).toMatch(/never mark the job approved: only the engineer's click does/);
  });

  it('plan tells the step to ask one question at a time through question.md, with its recommendation, never as prose in plan.md', () => {
    expect(plan).toMatch(/needs the engineer's approval of a design/);
    expect(plan).toContain('write `.work-loop/question.md` with one question and your recommended answer');
    expect(plan).toMatch(/one question at a time, never a list/);
    expect(plan).toMatch(/Don't leave questions as prose in `plan.md`/);
    expect(plan).toContain('`## Questions for Nick`');
  });

  it('the README holds the contract: the heading, the Recommended line, the card, the approved end, and that only Nick answers', () => {
    expect(readme).toContain('**A job that needs Nick\'s approval ends by asking**');
    expect(readme).toContain('`## Questions for Nick`');
    expect(readme).toContain('`Recommended: <answer>`');
    expect(readme).toMatch(/one question at a time on a card \(take the recommendation, answer differently, or Not now\)/);
    expect(readme).toMatch(/answered and approved/);
    expect(readme).toMatch(/only Nick's click answers/);
  });

  it('the section the skill describes is exactly what the app reads, and a finding that follows the old way is not read', async () => {
    const { parseQuestions } = await import('../../src/core/questions.js');
    const followsSkill = 'Summary: The plan\n\n## Found\nx\n\n## Questions for Nick\n\n1. Approve this plan?\n   Recommended: Yes, it answers all eight questions.\n';
    expect(parseQuestions(followsSkill)).toEqual([{ text: 'Approve this plan?', recommended: 'Yes, it answers all eight questions.' }]);
    const oldWay = 'Summary: The plan\n\n## Suggested reply\nQuestions for you: 1. Approve this plan?\n';
    expect(parseQuestions(oldWay)).toEqual([]);
  });
});

describe('a job across repos (D41, MR6)', () => {
  const flat = (step: (typeof STEPS)[number]): string => skill(step).replace(/\s+/g, ' ');
  const SECTION = '## If the job spans several repos';
  const readme = readFileSync(join(METHOD_DIR, 'README.md'), 'utf8').replace(/\s+/g, ' ');
  const MULTI_STEPS = ['understand', 'plan', 'build', 'fix', 'review', 'recheck'] as const;

  it('gives each step that edits or checks a repo one section at the end, and no other skill', () => {
    for (const step of MULTI_STEPS) {
      const text = skill(step);
      expect(text.split(SECTION), step).toHaveLength(2);
      expect(text.trimEnd().endsWith('.') || text.trimEnd().endsWith('`'), step).toBe(true);
      expect(text.indexOf(SECTION), step).toBeGreaterThan(text.indexOf('## This step'));
    }
    for (const step of ['plan-phase', 'update'] as const) expect(skill(step)).not.toContain(SECTION);
  });

  it('tells every step the command forms the app lets through, in place of "from the root, without cd"', () => {
    for (const step of ['plan', 'build', 'fix', 'review', 'recheck'] as const) {
      expect(flat(step), step).toMatch(/`cd <that repo's (folder|review copy)> && </);
      expect(flat(step), step).toMatch(/`git -C <that repo's (folder|review copy)> /);
    }
    expect(flat('understand')).toContain("`cd <that repo's folder> && <command>`");
  });

  it("has understand decide one job across repos or one per repo (D36: when unsure, one per repo), and only propose an extra repo", () => {
    const text = flat('understand');
    expect(text).toContain('**One job across repos, or one job per repo.**');
    expect(text).toContain('"a reviewer cannot judge repo A\'s diff without repo B\'s"');
    expect(text).toContain('**When unsure, one job per repo.**');
    expect(text).toContain('**Only the engineer adds a repo. You can only propose one.**');
    expect(text).toContain('`## Repos` section');
    expect(text).toContain('`- <name> (primary)`');
    expect(text).toContain('`- <name> (extra, after: <other>)`');
    expect(text).toContain('A name the app doesn\'t know stops the step');
    expect(text).toContain("A proposal doesn't make the job a hand off");
    expect(text).toContain('`<repo>:<path>`');
  });

  it('has plan state the merge order and each contract, and never settle the order itself, for a change nobody sees too', () => {
    const text = flat('plan');
    expect(text).toContain('you are always run, even for a change nobody will see');
    expect(text).toContain('an `## Order` section');
    expect(text).toContain("That order is the engineer's: never change it.");
    expect(text).toContain('a `## Contracts` section');
    expect(text).toContain('each contract one repo changes and another uses');
    expect(text).toContain('the file on each side');
  });

  it('has build and fix work per repo, keep a contract on both sides, and say "not run" for a repo, never the job', () => {
    for (const step of ['build', 'fix'] as const) {
      expect(flat(step), step).toContain('"not run" for that repo, never for the job');
      expect(flat(step), step).toContain('git -C <folder> commit');
    }
    expect(flat('build')).toContain('Keep each contract the plan names on both sides');
    expect(flat('fix')).toContain('Every finding has a `Repo:` line');
    expect(flat('fix')).toContain('Change only the repos with open findings');
    expect(flat('fix')).toContain('A contract-mismatch finding names the repo that is wrong: fix that side, not the other.');
  });

  it("has the review read each repo's diff from its review copy, carry a repo on every finding, and require the contract check", () => {
    const text = flat('review');
    expect(text).toContain("Read each repo's diff from its own review copy: `git -C <that repo's review copy> diff <its base commit>`");
    expect(text).toContain('**Findings carry a repo.**');
    expect(text).toContain('`Repo: <name>` line');
    expect(text).toContain('**The contract check is required.**');
    expect(text).toContain('`## Contract check`');
    expect(text).toContain('one list item for each contract one repo changes and another uses');
    expect(text).toContain('naming the file and line on both sides');
    expect(text).toContain('ending `ok` or `mismatch, finding N`');
    expect(text).toContain('A mismatch is a finding like any other: number it, give it a `Repo:` line for the repo that is wrong, and a failing test in that repo.');
    expect(text).toContain('`Tests: <repo>: <command> <its result>`');
    expect(text).toContain('`Tests: <repo>: not run (no test command)`');
    expect(text).toContain('`Open findings: N` counts the open findings of every repo.');
  });

  it('has the recheck cover the repos with open findings and check every contract again', () => {
    const text = flat('recheck');
    expect(text).toContain('Recheck each open finding in the repo its `Repo:` line names');
    expect(text).toContain('**Check every contract again.**');
    expect(text).toContain('Replace the `## Contract check` section with this run\'s');
    expect(text).toContain('`Tests: <repo>: not run (no test command)`');
  });

  it("holds the README's contract for it: the proposal, the plan, the findings and the check", () => {
    for (const word of ['## A job across repos', '`## If the job spans several repos`', '`## Repos`', '`parseBriefRepos`', '`## Order`', '`## Contracts`', '`Repo: <name>`', '`## Contract check`', '`contractCheckOf`', '`Tests: <repo>: <command> <result>`', 'A single-repo job\'s prompts and skills read exactly as before']) {
      expect(readme, word).toContain(word);
    }
    expect(readme).toContain('`cd <that repo\'s folder> && <its command>` and `git -C <that repo\'s folder> <git command>`');
  });

  it("is the section the app's own parsers read, and the single-repo rules above it are untouched", () => {
    // The rules that every step holds, and the single-repo end of each file, are still there, before the section.
    for (const step of MULTI_STEPS) {
      const before = skill(step).split(SECTION)[0] ?? '';
      expect(before, step).toContain('Run every command from there, without `cd`');
      expect(before, step).toContain('Work only inside this worktree.');
    }
  });
});
