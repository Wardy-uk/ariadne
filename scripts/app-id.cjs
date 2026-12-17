// ARIADNE's Windows AppUserModelID, in one place that TypeScript (src/app/about.ts), ESM scripts (setup-lib.mjs) and
// CommonJS config (electron-builder.cjs) can all load. test/app/app-id.test.ts fails if the id is written out anywhere
// else.
//
// The id was changed on 17 Dec 2026: Windows had remembered a wrong icon (Electron's atom) for the first one and kept it
// through an icon-cache clear, so the taskbar button never showed ARIADNE's own. A new id starts with no memory.
// PREVIOUS_APP_ID is kept only so a checkout can delete its own old HKCU key (src/runner/appid.ts's removeAppId).
// This file is the only place that string may appear.

'use strict';

module.exports = {
  APP_ID: 'tech.nurtur.ariadne.app',
  PREVIOUS_APP_ID: 'tech.nurtur.ariadne',
};
