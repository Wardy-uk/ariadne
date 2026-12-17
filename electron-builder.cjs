// The Windows installer: electron-builder's NSIS target, built by `npm run dist` (CI's release job, from a tag) into
// release/installer/. Per-user (no admin prompt), into %LOCALAPPDATA%\Programs\work-loop (a one-click per-user install
// is named after package.json's name, which keeps the old name until its own job; the exe, shortcuts and Apps & features
// entry say ARIADNE), with a Start menu entry and an uninstaller in Apps & features. test/scripts/installer.test.ts
// holds every line here to what it is for.
//
// The app ships as plain files, not an asar archive: claude reads the method plugin (--plugin-dir), Claude Code runs the
// approvals hook, and safe-remove runs on the app's own exe as node; none of them can read inside an asar. The app is
// all bundled by esbuild (dist/app), so no node_modules ship, and no data file ever does: jobs.sqlite, repos.json and
// the rest live in the engineer's data folders, which the uninstaller keeps unless asked (build/installer.nsh).

/** @type {import('electron-builder').Configuration} */
module.exports = {
  // The one app id constant, scripts/app-id.cjs (also the runtime's and setup's shortcut's).
  appId: require('./scripts/app-id.cjs').APP_ID,
  productName: 'ARIADNE',
  directories: { output: 'release/installer', buildResources: 'build' },
  asar: false,
  files: ['package.json', 'dist/app/**', '!dist/app/**/*.map', 'method/**', 'hook/**', 'scripts/safe-remove/**'],
  // Nothing native to build: the app's only dependency is Electron itself.
  npmRebuild: false,
  nodeGypRebuild: false,
  win: {
    target: [{ target: 'nsis', arch: ['x64', 'arm64'] }],
    // ARIADNE's own icon (the exe, the installer, the Start menu and desktop shortcuts), made by npm run icons from
    // assets/ariadne.svg and committed.
    icon: 'build/icon.ico',
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    createStartMenuShortcut: true,
    createDesktopShortcut: true,
    shortcutName: 'ARIADNE',
    runAfterFinish: true,
    // The uninstaller's own app-data delete is a recursive delete that may follow a link out of the folder: never.
    // build/installer.nsh deletes the data, only when the engineer says yes, through safe-remove.
    deleteAppDataOnUninstall: false,
    include: 'build/installer.nsh',
    artifactName: 'ARIADNE-Setup-${version}.exe',
  },
  // Releases are made by CI's release workflow (.github/workflows/release.yml), never by electron-builder, and never
  // from a laptop.
  publish: null,
};
