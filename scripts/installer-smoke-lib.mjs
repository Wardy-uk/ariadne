// The installer's smoke check, run by CI's release job on the installer it has just built (scripts/installer-smoke.mjs),
// with everything it touches passed in, so a test runs it on fakes (test/scripts/installer-smoke.test.ts).
//
// It installs and uninstalls ARIADNE for the user running it, so it runs only where CI=true, and refuses a machine that
// already has ARIADNE data: it never touches an engineer's.

/** The files an installed copy must have as real files (not in an asar): claude, Claude Code and node read them. */
export const INSTALLED_FILES = [
  'ARIADNE.exe',
  'resources/app/package.json',
  'resources/app/dist/app/main.mjs',
  'resources/app/dist/app/preload.cjs',
  'resources/app/dist/app/index.html',
  'resources/app/dist/app/icons/ariadne.ico',
  'resources/app/dist/app/icons/ariadne-16.png',
  'resources/app/dist/app/icons/ariadne-waiting-16.png',
  'resources/app/method/.claude-plugin/plugin.json',
  'resources/app/hook/permission-request.mjs',
  'resources/app/scripts/safe-remove/safe-remove.cjs',
  'resources/app/scripts/safe-remove/link-safe.cjs',
];

/** Files no installed copy may carry: they are an engineer's data, or an archive the scripts can't read. */
export const NEVER_INSTALLED = ['resources/app.asar', 'resources/app/repos.json', 'resources/app/jobs.sqlite', 'resources/app/.work-loop', 'resources/app/node_modules'];

/** The uninstaller electron-builder writes into the install folder. */
export const UNINSTALLER = 'Uninstall ARIADNE.exe';

/**
 * Runs the check. Resolves to 0 when every step held, else 1 (each failure said). `installer` is the built
 * ARIADNE-Setup-<version>.exe.
 *
 * tools: run(file, args, env?) → exit code; exists(path); mkdir(path); write(path, text); read(path) → text;
 * junction(link, target); runKey() → the HKCU Run value "ARIADNE" or null; deleteRunKey(); say(line);
 * join(...parts); ci (process.env.CI === 'true'); tmp (a fresh scratch folder); localAppData; appData.
 */
export async function runSmoke(installer, tools) {
  const t = tools;
  const failures = [];
  const check = (ok, line) => {
    t.say(`${ok ? 'ok  ' : 'FAIL'}  ${line}`);
    if (!ok) failures.push(line);
    return ok;
  };

  if (!t.ci) {
    t.say("refusing: the smoke check installs and uninstalls ARIADNE for the user running it, so it runs only in CI (CI=true).");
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
  const dir = t.join(t.tmp, 'ARIADNE');
  const exe = t.join(dir, 'ARIADNE.exe');
  const uninstaller = t.join(dir, UNINSTALLER);
  const startMenu = t.join(t.appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'ARIADNE.lnk');
  // NSIS takes /D= last and unquoted; _?= makes the uninstaller run in place and wait, so its exit code is the result.
  const install = (...extra) => t.run(installer, ['/S', ...extra, `/D=${dir}`]);
  const uninstall = (...extra) => t.run(uninstaller, ['/S', ...extra, `_?=${dir}`]);

  // Data made beforehand, as an engineer's would be, in both folders.
  for (const folder of [data, userData]) {
    t.mkdir(folder);
    t.write(t.join(folder, 'smoke-marker.txt'), 'kept\n');
  }

  // 1. A fresh install: the app's files as real files, the Start menu entry, start at login on.
  if (!check((await install()) === 0, `the installer ran silently into ${dir}`)) return 1;
  for (const f of INSTALLED_FILES) check(t.exists(t.join(dir, ...f.split('/'))), `installed ${f}`);
  for (const f of NEVER_INSTALLED) check(!t.exists(t.join(dir, ...f.split('/'))), `not installed: ${f}`);
  check(t.exists(startMenu), 'the Start menu entry ARIADNE is there');
  const run = t.runKey();
  check(run !== null && run.toLowerCase().includes(exe.toLowerCase()), `start at login is on after a fresh install (${run ?? 'no Run value'})`);

  // 2. The app's own exe runs as node, so an installed copy needs no Node: safe-remove's dry run on a missing folder.
  const asNode = await t.run(exe, [t.join(dir, 'resources', 'app', 'scripts', 'safe-remove', 'safe-remove.cjs'), t.join(t.tmp, 'not-there'), '--dry-run'], {
    ELECTRON_RUN_AS_NODE: '1',
  });
  check(asNode === 0, 'ARIADNE.exe runs safe-remove as node (ELECTRON_RUN_AS_NODE=1)');

  // 3. An update (--updated) after the engineer turned start at login off: it stays off, and the data stays.
  t.deleteRunKey();
  check((await install('--updated')) === 0, 'an update installed over it silently');
  check(t.runKey() === null, 'start at login, turned off, stays off after an update');
  check(t.exists(t.join(data, 'smoke-marker.txt')), 'the update kept the data');

  // 4. A silent uninstall keeps both data folders, and takes the app and its Start menu entry away.
  check((await uninstall()) === 0, 'the uninstaller ran silently');
  check(!t.exists(exe), 'the app is gone');
  check(!t.exists(startMenu), 'the Start menu entry is gone');
  for (const folder of [data, userData]) check(t.exists(t.join(folder, 'smoke-marker.txt')), `a silent uninstall kept ${folder}`);

  // 5. Asked to delete the data (--delete-ariadne-data, the silent form of the engineer's Yes), it deletes both
  //    folders and never through a link: a junction in a job folder to a folder outside is unlinked, its target kept.
  const outside = t.join(t.tmp, 'outside');
  t.mkdir(outside);
  t.write(t.join(outside, 'keep.txt'), 'keep\n');
  const modules = t.join(data, 'work', 'jobs', 'job-smoke', 'node_modules');
  t.mkdir(modules);
  t.junction(t.join(modules, 'linked'), outside);
  check((await install()) === 0, 'installed again');
  check(t.runKey() !== null, 'a fresh install turns start at login on again');
  check((await uninstall('--delete-ariadne-data')) === 0, 'the uninstaller ran with --delete-ariadne-data');
  check(t.runKey() === null, 'an uninstall takes the start at login value away');
  check(!t.exists(data), `${data} is deleted`);
  check(!t.exists(userData), `${userData} is deleted`);
  check(t.exists(t.join(outside, 'keep.txt')) && t.read(t.join(outside, 'keep.txt')) === 'keep\n', 'the folder the junction pointed at is untouched');

  t.say(failures.length === 0 ? 'the installer smoke check passed' : `the installer smoke check failed: ${failures.length} step(s)`);
  return failures.length === 0 ? 0 : 1;
}
