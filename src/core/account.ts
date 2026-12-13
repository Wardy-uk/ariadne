// Who each tool says is signed in, and the account the engineer confirmed as theirs. Pure.
//
// Only a few named fields a tool reports about its own sign-in, never a token: twg's `user get` (accountId, name,
// email), gh's `gh api user` (id, login, name) and claude's `auth status` (email, orgId, orgName: claude reports no
// display name and no account id, so its "account" is the email within its organisation).

import type { SignInTool } from './signin.js';

/** The account a tool reports. `name` is the main word shown, `login` the one in brackets (or null). */
export interface Account {
  /** twg's accountId; gh's numeric id, as a string; claude's `<email>|<orgId>`. */
  id: string;
  /** twg's display name; gh's name, or its login when GitHub has none; claude's email. */
  name: string;
  /** twg's email; gh's login; claude's organisation's name. Null when the tool reports none. */
  login: string | null;
}

/** An account the engineer said Yes to on Setup: the id, the name and login, and when. Nothing else is kept. */
export interface ConfirmedAccount extends Account {
  tool: SignInTool;
  at: string;
}

/** "Signed in as A Pilot (a@x.test)", or "Signed in as apilot" when the second word adds nothing. */
export function accountWords(account: Account): string {
  return account.login && account.login !== account.name ? `Signed in as ${account.name} (${account.login})` : `Signed in as ${account.name}`;
}

/**
 * Whether a row asks "Is this you?": `first` (nothing confirmed for the tool yet), `changed` (the tool now reports
 * another account than the confirmed one), or null (it reports the confirmed one, or no account at all).
 */
export type AccountAsk = 'first' | 'changed' | null;

export function accountAsk(account: Account | null, confirmed: ConfirmedAccount | null): AccountAsk {
  if (account === null) return null;
  if (confirmed === null) return 'first';
  return account.id === confirmed.id ? null : 'changed';
}

/** Waiting on you's line for a changed account. */
export function changedLine(tool: SignInTool, account: Account, confirmed: ConfirmedAccount): string {
  return `${tool} is now signed in as ${account.name}, not ${confirmed.name}: is this right?`;
}

/** Why Up next and the Jira writes wait while twg's account is not confirmed. */
export const TWG_NOT_CHECKED = "Waiting for twg's account to be checked";
export const TWG_NOT_CONFIRMED = "Waiting for you to confirm twg's account on Setup";

export function twgChangedHold(account: Account, confirmed: ConfirmedAccount): string {
  return `twg is now signed in as ${account.name}, not ${confirmed.name}: confirm it on Setup`;
}
