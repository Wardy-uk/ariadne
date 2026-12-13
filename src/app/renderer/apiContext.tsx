// Where the screens get the app's API: from the host, through a React context. The desktop window supplies the API its
// preload exposes (main.tsx); NEURO's Agents page supplies its own, calling its backend. No screen reads a global.

import { type ReactNode, createContext, useContext } from 'react';
import type { WorkLoopApi } from '../api.js';

const ApiContext = createContext<WorkLoopApi | null>(null);

/** What a call says when the screens were drawn with no ApiProvider around them. */
export const NO_API = 'no ARIADNE API: draw the screens inside <ApiProvider api={...}>';

/** Gives every screen inside it the host's API. */
export function ApiProvider({ api, children }: { api: WorkLoopApi; children?: ReactNode }) {
  return <ApiContext.Provider value={api}>{children}</ApiContext.Provider>;
}

/**
 * Stands in when no provider is there: drawing still works (nothing calls the API while drawing), and any call says
 * what is missing instead of reaching for a global.
 */
const missing = new Proxy({} as WorkLoopApi, {
  get: (_target, name) => () => {
    throw new Error(`${NO_API} (${String(name)})`);
  },
});

/** The host's API, from the nearest ApiProvider. */
export function useApi(): WorkLoopApi {
  return useContext(ApiContext) ?? missing;
}

/**
 * The host's API under the shape the desktop window's global has: `const window = useHostWindow();` makes a
 * component's `window.workLoop.openPr(...)` call the provider's API, never the global. Only for components whose calls
 * the tests pin in that form (MergeControl, PrLine, the box, the project screens); the rest call `useApi()` directly.
 */
export function useHostWindow(): { workLoop: WorkLoopApi } {
  return { workLoop: useApi() };
}
