// CI's update check, run by the release workflow's update-from-previous job once a release is published
// (scripts/update-e2e.mjs), with everything it touches passed in, so a test runs it on fakes
// (test/scripts/update-e2e.test.ts).
//
// It takes the previous published release's installer, installs it silently into a scratch folder, points its update
// source at this repo, and runs the app's real update check (src/app/update-cli.ts, run with the installed exe as node):
// it must find the release just published, download it and install it, leaving the new version installed. With no
// previous release (the very first one) it says so and passes.
//
// It installs and uninstalls ARIADNE for the user running it and ends any ARIADNE.exe, so it runs only where CI=true,
// and refuses a machine that already has ARIADNE data: it never touches an engineer's.

const SETUP = (version) => `ARIADNE-Setup-${version}.exe`;
const UNINSTALLER = 'Uninstall ARIADNE.exe';
const TAG = /^v\d+\.\d+\.\d+$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const POLL_EVERY_MS = 5000;
const POLL_FOR_MS = 3 * 60 * 1000;

/**
 * Runs the check for the release just published as `tag`, from `repo` (OWNER/REPO). Resolves to 0 when it held (or
 * there was no previous release), else 1 (each failure said).
 *
 * tools: run(file, args, env?) → { code, stdout }; exists(path); mkdir(path); write(path, text); read(path) → text;
 * copy(from, to); sleep(ms); say(line); join(...parts); ci (process.env.CI === 'true'); tmp (a fresh scratch folder);
 * localAppData; appData; fallbackCli (a built update-cli.mjs to use when the installed copy predates it, or null).
 */
export async function runUpdateE2e(tag, repo, tools) {
  const t = tools;
  const failures = [];
  const check = (ok, line) => {
    t.say(`${ok ? 'ok  ' : 'FAIL'}  ${line}`);
    if (!ok) failures.push(line);
    return ok;
  };
  const fail = (line) => {
    check(false, line);
    return 1;
  };

  if (!t.ci) {
    t.say('refusing: the update check installs and uninstalls ARIADNE and ends ARIADNE.exe, so it runs only in CI (CI=true).');
    return 1;
  }
  if (!TAG.test(tag) || !REPO.test(repo)) {
    t.say(`refusing: "${tag}" isn't a release tag (v1.2.3) or "${repo}" isn't OWNER/REPO.`);
    return 1;
  }
  // NSIS takes /D= and _?= unquoted, so the scratch folder can't have a space in it.
  if (/\s/.test(t.tmp)) {
    t.say(`refusing: the scratch folder ${t.tmp} has a space in it, which NSIS's /D= can't take.`);
    return 1;
  }
  const data = t.join(t.localAppData, 'work-loop');
  const userData = t.join(t.appData, 'work-loop');
  if (t.exists(data) || t.exists(userData)) {
    t.say(`refusing: ${data} or ${userData} is already there, and this check never touches an engineer's data.`);
    return 1;
  }

  // 1. The previous published release: the newest one older than this tag (drafts and prereleases are left out by gh).
  const listed = await t.run('gh', ['release', 'list', '--repo', repo, '--exclude-drafts', '--exclude-pre-releases', '--json', 'tagName', '--limit', '20']);
  if (listed.code !== 0) return fail(`gh couldn't list ${repo}'s releases (exit code ${listed.code})`);
  let tags;
  try {
    tags = JSON.parse(listed.stdout).map((r) => r.tagName);
  } catch {
    return fail("gh's list of releases wasn't JSON");
  }
  // The newest release older than this tag: a patch cut after a later version must not pick that later version.
  const numbers = (name) => name.slice(1).split('.').map(Number);
  const olderThan = (a, b) => {
    const x = numbers(a);
    const y = numbers(b);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
    return false;
  };
  const previous = tags
    .filter((name) => typeof name === 'string' && TAG.test(name) && olderThan(name, tag))
    .sort((a, b) => (olderThan(a, b) ? 1 : -1))[0];
  if (!previous) {
    t.say('no previous release: nothing to update from');
    return 0;
  }
  const from = previous.slice(1);
  const to = tag.slice(1);
  t.say(`updating from ${previous} to ${tag}`);

  // 2. Its installer.
  const downloads = t.join(t.tmp, 'previous');
  t.mkdir(downloads);
  const got = await t.run('gh', ['release', 'download', previous, '--repo', repo, '--pattern', SETUP(from), '--dir', downloads, '--clobber']);
  const installer = t.join(downloads, SETUP(from));
  if (!check(got.code === 0 && t.exists(installer), `downloaded ${SETUP(from)} from ${previous}`)) return 1;

  // 3. Installed silently, as a pilot's first install. NSIS takes /D= last and unquoted.
  const dir = t.join(t.tmp, 'ARIADNE');
  const exe = t.join(dir, 'ARIADNE.exe');
  const appDir = t.join(dir, 'resources', 'app');
  const installedVersion = () => {
    try {
      return JSON.parse(t.read(t.join(appDir, 'package.json'))).version;
    } catch {
      return null;
    }
  };
  if (!check((await t.run(installer, ['/S', `/D=${dir}`])).code === 0, `${SETUP(from)} installed silently into ${dir}`)) return 1;

  try {
    if (!check(installedVersion() === from, `the installed version is ${from} (it reads ${installedVersion()})`)) return 1;

    // 4. Its data folder, as the app would make it, with the update source pointing at this repo.
    t.mkdir(data);
    t.write(t.join(data, 'update.json'), `${JSON.stringify({ source: repo })}\n`);

    // The check itself is src/app/update-cli.ts. An installed copy older than it has none: the one built from this
    // tag's checkout is copied in (it reads the version from the install's own package.json, so it runs as that copy).
    const cli = t.join(appDir, 'dist', 'app', 'update-cli.mjs');
    if (!t.exists(cli)) {
      if (!check(Boolean(t.fallbackCli), `${previous} predates update-cli.mjs and no built one was given`)) return 1;
      t.copy(t.fallbackCli, cli);
      t.say(`note  ${previous} has no update-cli.mjs: using the one built from ${tag}`);
    }
    const runCli = async (...extra) => {
      const r = await t.run(exe, [cli, data, ...extra], { ELECTRON_RUN_AS_NODE: '1' });
      const line = r.stdout.split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'));
      let json = null;
      try {
        json = line ? JSON.parse(line) : null;
      } catch {
        json = null;
      }
      return { code: r.code, json };
    };

    // 5. The real check: it must find the release just published, download it and decide to install it.
    const found = await runCli();
    const state = found.json?.state;
    if (!check(found.json !== null && state?.kind === 'ready' && state.version === to, `the update check found ${to}, downloaded and checked it (state: ${JSON.stringify(state ?? null)}, exit code ${found.code})`)) return 1;
    if (!check(found.json.decided?.act === 'install', `startup would install it (decided: ${JSON.stringify(found.json.decided ?? null)})`)) return 1;

    // 6. The install at the next restart: the helper waits for the CLI (which ends at once), then runs the installer.
    const started = await runCli('--install');
    if (!check(started.code === 0 && started.json?.decided?.act === 'install', `the install helper started (exit code ${started.code})`)) return 1;

    // 7. The installed version must become the new one.
    let waited = 0;
    while (installedVersion() !== to && waited < POLL_FOR_MS) {
      await t.sleep(POLL_EVERY_MS);
      waited += POLL_EVERY_MS;
    }
    if (!check(installedVersion() === to, `the installed version is ${to} after the update (it reads ${installedVersion()})`)) return 1;
    // The helper logs the installer's exit code once it has finished writing the install.
    const log = t.join(data, 'logs', 'update.log');
    let ended = null;
    for (let tries = 0; tries < 12 && ended === null; tries++) {
      ended = (t.exists(log) ? /the installer ended with exit code (\d+)/.exec(t.read(log)) : null)?.[1] ?? null;
      if (ended === null) await t.sleep(POLL_EVERY_MS);
    }
    check(ended === '0', `the install helper logged the installer's exit code (${ended ?? 'none seen'})`);
  } finally {
    // --force-run starts the new ARIADNE after an update: end it, then uninstall, deleting the data this check made.
    await t.run('taskkill', ['/F', '/IM', 'ARIADNE.exe']);
    await t.sleep(2000);
    const gone = (await t.run(t.join(dir, UNINSTALLER), ['/S', '--delete-ariadne-data', `_?=${dir}`])).code === 0;
    check(gone && !t.exists(exe) && !t.exists(data), 'ARIADNE.exe ended, then uninstalled with --delete-ariadne-data');
  }

  t.say(failures.length === 0 ? `the update from ${previous} to ${tag} passed` : `the update check failed: ${failures.length} step(s)`);
  return failures.length === 0 ? 0 : 1;
}
