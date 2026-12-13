// Why the Jira writes wait on twg's account (the desktop's `AppState.jiraHold`), for the Jira write card. A host that
// provides none (NEURO's Agents page) gets null: nothing waits there.

import { createContext, useContext } from 'react';

export const AccountHoldContext = createContext<string | null>(null);

/** The why the Jira write card shows, with Write it greyed, or null. */
export function useAccountHold(): string | null {
  return useContext(AccountHoldContext);
}
