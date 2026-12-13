// Anything in a text that looks like a secret, found and masked, pure. The report to NEURO masks with `[hidden]`
// (report.ts `scrub`); feedback sent to Jira masks with `[removed]` and says how many it took out. One list, so the
// two can't drift.

type Replacer = (mask: string, ...groups: string[]) => string;

/** Secret-looking runs, each replaced whole (or, for `name=value` and `user:pass@`, only the secret part). */
const SECRETS: [RegExp, Replacer][] = [
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, (mask) => mask],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, (mask) => mask],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, (mask) => mask],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, (mask) => mask],
  [/\bAKIA[0-9A-Z]{16}\b/g, (mask) => mask],
  [/\bBearer\s+(?!\[)\S+/gi, (mask) => `Bearer ${mask}`],
  // A URL's user and password: `https://user:pass@host`, `Server=tcp:...` aside. The password goes.
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)@/gi, (mask, lead = '') => `${lead}${mask}@`],
  // `name=value` and `name: value`, as in .env files and connection strings (`Password=p;`, `Pwd=p;`, `AccountKey=k;`),
  // with a prefixed name (`DB_PASSWORD=`, `GITHUB_TOKEN=`, `MY_API_KEY=`) or a quoted one (JSON's `"password": "p"`).
  // In the JSON form, a quoted value keeps its quotes around the mask; otherwise the whole value goes.
  [
    /(["']?)\b((?:[A-Za-z0-9]+[_.-])*(?:password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|client[_-]?secret|account[_-]?key|shared[_-]?access[_-]?key))\1(\s*[=:]\s*)(?!Bearer\s)("[^"]*"|'[^']*'|[^\s,;&"'}]+)/gi,
    (mask, quote = '', name = '', sep = '', value = '') => {
      const q = quote !== '' && (value.startsWith('"') || value.startsWith("'")) ? (value[0] ?? '') : '';
      return `${quote}${name}${quote}${sep}${q}${mask}${q}`;
    },
  ],
  [/\b[0-9a-f]{32,}\b/gi, (mask) => mask],
];

/**
 * One part of a path, a repo name or a PR link: a word in lower case, UPPER case, Capitalised or camelCase, with digits
 * only at its end (`v2`, `api2`), or digits alone (`4567`). A random key's parts mix case and digits anyhow
 * (`wJalrXUtnFEMI`, `K7MDENG`).
 */
const WORD = /^(?:[a-z]+|[A-Z]+|[A-Z]?[a-z]+(?:[A-Z][a-z]+)*)\d*$|^\d+$/;

/**
 * A long base64-like run is masked when it has upper and lower case and a digit, and any part of it (split at `/`, `-`
 * and `_`; a `+` or `=`, never in a path, stays in its part and so breaks the word) isn't a word. A path or PR link
 * (`.../_git/IdentityServer/pullrequest/4567`) is all words, so it stays; a key keeps no word shape, wherever its `/`,
 * `-` or `_` fall.
 */
const LONG_RUN = /[A-Za-z0-9+/_-]{40,}={0,2}/g;
const looksRandom = (run: string): boolean =>
  /[a-z]/.test(run) &&
  /[A-Z]/.test(run) &&
  /\d/.test(run) &&
  run
    .split(/[/_-]+/)
    .filter((part) => part !== '')
    .some((part) => !WORD.test(part));

/** How many capture groups a pattern has. */
function groupCount(re: RegExp): number {
  return (new RegExp(`${re.source}|`).exec('')?.length ?? 1) - 1;
}

/** The text with anything that looks like a key, token, password or connection string's secret replaced by `mask`. */
export function maskSecrets(text: string, mask: string): { text: string; removed: number } {
  let removed = 0;
  let out = text;
  for (const [re, to] of SECRETS) {
    const count = groupCount(re);
    out = out.replace(re, (match: string, ...rest: unknown[]) => {
      // replace() passes the groups, then the offset and the whole text: only the groups are wanted.
      const groups = rest.slice(0, count).map((g) => (typeof g === 'string' ? g : ''));
      // A value masked already (`token: Bearer [removed]`) isn't counted twice.
      if (groups.length > 0 && (groups[groups.length - 1] ?? '').replace(/^["']|["']$/g, '') === mask) return match;
      removed++;
      return to(mask, ...groups);
    });
  }
  out = out.replace(LONG_RUN, (run) => {
    if (!looksRandom(run)) return run;
    removed++;
    return mask;
  });
  return { text: out, removed };
}

export const REMOVED = '[removed]';

/** Feedback's guard: each secret-looking thing becomes `[removed]`, and how many were taken out. */
export function removeSecrets(text: string): { text: string; removed: number } {
  return maskSecrets(text, REMOVED);
}
