import { describe, expect, it } from 'vitest';
import { whyAsk } from '../../src/runner/asking.js';
import { CHECKED, NEVER_TRUST } from '../../src/runner/permissions.js';

const FOLDER = 'C:/Users/N/work-loop/work/jobs/job-1';
const bash = (command: string): string | null => whyAsk('Bash', { command }, FOLDER);

describe('when a step command must reach Nick, whatever the safety check says', () => {
  it("lets the brief's local commands through to the check: deletes in the folder, env-var prefixes, pipes", () => {
    // ND-615's build step and job-c2a323's reviewer each raised a card for these.
    expect(bash('rm -rf build; npm run build > .work-loop/tmp/build.log 2>&1; tail -5 .work-loop/tmp/build.log')).toBeNull();
    expect(bash('WALL_REPORT=1 node backend/scripts/run-tests.js backend/services/floor-plan.test.js | tail -40')).toBeNull();
    expect(bash('git clean -fdx dist && git reset --hard HEAD && ls 2>/dev/null')).toBeNull();
    expect(bash(`ls ${FOLDER}/src && cat ${FOLDER.replace('C:', '/c')}/README.md`)).toBeNull();
  });

  it('always asks for the never-trust list and for anything that leaves the folder, in plain words', () => {
    const cases: [string, string][] = [
      ['git push origin live', 'it would change the shared repo'],
      ['FOO=1 git -C . push --force origin HEAD', 'it would change the shared repo'],
      ['git merge other', 'it would merge branches'],
      ['git branch -D old', 'it would delete a branch'],
      ['gh pr merge 1', 'it would act on GitHub or Azure DevOps'],
      // Only the app's own isGitHubSearch lets a search in Nick's orgs through; every other gh command keeps its reason.
      ['gh pr list', 'it would act on GitHub or Azure DevOps'],
      ['gh repo clone PropertyTechnology/leadpro-admin', 'it would act on GitHub or Azure DevOps'],
      ['gh search code x --owner someone-else', 'it would act on GitHub or Azure DevOps'],
      ['az repos pr list', 'it would act on GitHub or Azure DevOps'],
      ['twg jira workitem update ND-1 --summary x', 'it would write to Jira'],
      ['curl https://example.com', 'it would reach the internet'],
      ['npm test && wget -q http://x', 'it would reach the internet'],
      ['ssh pi5 echo hi', 'it would reach another machine'],
      ['npm install left-pad', 'it would download from the internet'],
      ['git pull', 'it would download from the internet'],
      ['winget install Git.Git', 'it would install software on your machine'],
      ['npm i -g typescript', 'it would install software on your machine'],
      ['pip install requests', 'it would install software on your machine'],
      ['npm publish', 'it would publish or deploy something'],
      ['git config --global user.name x', 'it would change settings on your machine'],
      ['setx PATH x', 'it would change settings on your machine'],
      ['bash -c "git status"', "it runs a command through another shell, which the app can't read"],
      ['cmd //c "mklink /J a b"', "it runs a command through another shell, which the app can't read"],
      ['rm -rf C:/tmp/vb', "it would touch files outside the job's copy"],
      ['rm -rf /c/tmp/vb', "it would touch files outside the job's copy"],
      ['cp a.js C:\\tmp\\a.js', "it would touch files outside the job's copy"],
      ['rm -rf ../other', "it would touch files outside the job's copy"],
      ['cat ~/.ssh/id_rsa', "it would touch files outside the job's copy"],
      ['node build.js --out=/tmp/x', "it would touch files outside the job's copy"],
      ['rm -rf $TARGET', "it deletes a path the app can't read"],
    ];
    for (const [command, why] of cases) expect([command, bash(command)]).toEqual([command, expect.stringContaining(why)]);
  });

  it('has a reason for every never-trust rule, so the check can never let one through; deletes in the folder go to the check', () => {
    const command = (rule: string): string => (/^Bash\((.+?)( \*)?\)$/.exec(rule)?.[1] ?? rule) + (rule.endsWith(' *)') ? ' x' : '');
    for (const rule of NEVER_TRUST) expect([rule, bash(command(rule))]).toEqual([rule, expect.any(String)]);
    for (const rule of CHECKED) expect([rule, bash(command(rule))]).toEqual([rule, null]);
  });

  it('always asks for a tool other than Bash: only commands can be let through', () => {
    expect(whyAsk('WebFetch', { url: 'https://example.com' }, FOLDER)).toBe("it would reach a website that isn't linked in the request");
    expect(whyAsk('Write', { file_path: 'C:/x.txt' }, FOLDER)).toBe("it would change a file outside the job's copy");
    expect(whyAsk('Read', { file_path: 'C:/x.txt' }, FOLDER)).toBe("it would read a file outside the job's copy");
    expect(whyAsk('NotebookEdit', {}, FOLDER)).toBe("it wants to use NotebookEdit, which this step isn't cleared for");
  });
});
