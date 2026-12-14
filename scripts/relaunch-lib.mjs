// restart-self's second half (scripts/relaunch.mjs), with everything it touches passed in, so tests can run it with
// fakes.
//
// Why the app's command is started the way it is, on Windows (libuv, Node's process layer):
//
// - Not detached. A detached child gets no console at all, so the first console program below it (npm's node) gets
//   a brand-new console that nothing asked to hide: a visible window showing the build, and closing it, or a Ctrl+C
//   in it, ends ARIADNE. Without detached, windowsHide starts it with CREATE_NO_WINDOW: a console with no window,
//   which npm, the build, electron's launcher and electron share. Nothing on screen can end them.
// - windowsHide gives CREATE_NO_WINDOW only when no stdio entry is an inherited file descriptor, so the output comes
//   back on pipes ('ignore' and 'pipe' only), and this script writes it to the log itself.
// - A child that isn't detached is killed when its node parent exits (libuv's kill-on-close job object). So this
//   script stays running until the app's command ends, rather than starting it and exiting. It was itself started
//   by the old app so as to outlive it (src/app/restart.ts: through WMI on Windows, which breaks away from any job
//   object the old app is in; a detached child inherits the job and dies with it, 14 Dec 2026).
// - Its first log line is written as soon as it starts, before it waits for the old app.

/** How long the old app has to exit before nothing is started. */
export const OLD_APP_WAIT_MS = 120_000;
/** How often to look whether the old app is still there. */
export const POLL_MS = 500;
/** After it has gone: a moment for its helpers to go too (the lock and the control port go with the process). */
export const SETTLE_MS = 1000;
/** Once the app's command has exited: how long the rest of its output may take to come through the pipes. */
export const DRAIN_MS = 2000;

/** The app's command. npm is a .cmd on Windows, so it runs through cmd; the line is the app's own, nothing from a job. */
export function appCommand(platform) {
  return platform === 'win32' ? { file: 'cmd.exe', args: ['/d', '/s', '/c', '"npm run app"'] } : { file: 'npm', args: ['run', 'app'] };
}

/** The spawn options for the app's command: in the checkout, a console with no window, output on pipes. */
export function appSpawnOptions(checkout) {
  return { cwd: checkout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true };
}

/**
 * relaunch.mjs <the old app's pid> <the checkout> <log file>. Resolves to the exit code: 2 for bad arguments, 1 when
 * the old app doesn't exit in time or the command can't start, else the app's command's own exit code, once it ends.
 *
 * tools: spawn(file, args, options) (child_process.spawn's shape); alive(pid); append(text) (to the log, as is);
 * now() (ms); sleep(ms); platform.
 */
export async function runRelaunch(argv, tools) {
  const [pidText, checkout] = argv;
  const pid = Number(pidText);
  const say = (text) => tools.append(`${new Date(tools.now()).toISOString()}  ${text}\n`);

  if (!Number.isInteger(pid) || pid <= 0 || !checkout) {
    say(`usage: relaunch.mjs <pid> <checkout> <log file>; got ${argv.join(' ')}`);
    return 2;
  }

  // The very first line, before any waiting: on 13 and 14 Dec 2026 restart-self died three times with nothing in the
  // log at all, so no one could tell a relauncher that never started from one killed while it waited for the old app.
  say(`relauncher started (pid ${tools.pid ?? 'unknown'}, ${tools.platform}): waiting for the old app (pid ${pid}) to exit, then npm run app in ${checkout}`);

  const end = tools.now() + OLD_APP_WAIT_MS;
  while (tools.alive(pid)) {
    if (tools.now() > end) {
      say(`the old app (pid ${pid}) is still running after two minutes: not starting another. Start ARIADNE by hand.`);
      return 1;
    }
    await tools.sleep(POLL_MS);
  }
  await tools.sleep(SETTLE_MS);

  say(`the old app (pid ${pid}) has exited: npm run app in ${checkout}`);
  const { file, args } = appCommand(tools.platform);
  const child = tools.spawn(file, args, appSpawnOptions(checkout));
  const pipes = [child.stdout, child.stderr].filter(Boolean);
  for (const stream of pipes) {
    stream.setEncoding('utf8');
    stream.on('data', (text) => tools.append(text));
  }
  const drained = Promise.all(
    pipes.map(
      (stream) =>
        new Promise((r) => {
          stream.once('end', r);
          stream.once('close', r);
        }),
    ),
  );
  return new Promise((resolve) => {
    let ended = false;
    child.on('error', (err) => {
      say(`couldn't start npm run app: ${err.message}`);
      if (!ended) {
        ended = true;
        resolve(1);
      }
    });
    // On exit, not close: close waits for every write end of the pipes to shut, and the app hands them on. The next
    // restart's relauncher, started by the app, inherits them, and so does the app after it, so close would only come
    // once that later app had gone, and each restart would leave the one before it running. So: the command has
    // ended; a moment for the rest of its output, then let go of the pipes.
    child.on('exit', async (code, signal) => {
      if (ended) return;
      ended = true;
      await Promise.race([drained, tools.sleep(DRAIN_MS)]);
      for (const stream of pipes) stream.destroy();
      say(`npm run app ended (${code === null ? `signal ${signal}` : `code ${code}`})`);
      resolve(code === null ? 1 : code);
    });
  });
}
