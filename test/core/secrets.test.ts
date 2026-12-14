import { describe, expect, it } from 'vitest';
import { maskSecrets, removeSecrets } from '../../src/core/secrets.js';
import { scrub } from '../../src/app/report.js';

const GH = `ghp_${'a1B2'.repeat(9)}`;

describe('removing secrets from feedback (check 7)', () => {
  it('replaces a GitHub token, password=, a Bearer token and a connection string password, and counts them', () => {
    const text = `token ${GH} broke; password=hunter2 in .env; header Bearer abc.def; conn Server=x;User Id=u;Password=p;`;
    const r = removeSecrets(text);
    expect(r.text).not.toContain(GH);
    expect(r.text).not.toContain('hunter2');
    expect(r.text).not.toContain('abc.def');
    expect(r.text).not.toMatch(/Password=p;/);
    expect(r.text).toContain('password=[removed]');
    expect(r.text).toContain('Bearer [removed]');
    expect(r.text).toContain('Server=x;User Id=u;Password=[removed];');
    expect(r.removed).toBe(4);
  });

  it("takes a URL's password and an ADO-style key, and Pwd= in a connection string", () => {
    const r = removeSecrets('db at postgres://app:s3cretP4ss@db.local/x; AccountKey=Zm9vYmFy; Data Source=y;Pwd=q1;');
    expect(r.text).toContain('postgres://app:[removed]@db.local/x');
    expect(r.text).toContain('AccountKey=[removed]');
    expect(r.text).toContain('Pwd=[removed];');
    expect(r.removed).toBe(3);
  });

  it('leaves plain prose, file paths and PR links as they are', () => {
    const text = [
      'The approval card for npm run build kept coming back in src/runner/runner.ts.',
      'C:\\Users\\someone\\work-loop\\work\\jobs\\job-1\\.work-loop\\brief.md',
      'https://github.com/Wardy-uk/work-loop/pull/29',
      'https://tfs.example.local/tfs/Collection/Project/_git/IdentityServer/pullrequest/4567',
    ].join('\n');
    expect(removeSecrets(text)).toEqual({ text, removed: 0 });
  });

  it("doesn't count a value masked already twice", () => {
    expect(removeSecrets('token: Bearer xyz').removed).toBe(1);
    // A second scan (the summary is cut from the scanned text) finds nothing more, quoted or not.
    const once = removeSecrets('{"password": "hunter2"} DB_PASSWORD=x');
    expect(once.text).toBe('{"password": "[removed]"} DB_PASSWORD=[removed]');
    expect(removeSecrets(once.text)).toEqual({ text: once.text, removed: 0 });
  });

  it('leaves words that only begin like a secret name alone', () => {
    const text = 'the tokenizer: fast; passwordless sign-in; secrets are kept; keyboard=uk';
    expect(removeSecrets(text)).toEqual({ text, removed: 0 });
  });

  it('is the list the report to NEURO masks by, with its own word', () => {
    expect(scrub(`k ${GH} password=x`)).toBe('k [hidden] password=[hidden]');
    expect(maskSecrets('Bearer q', '[hidden]').text).toBe('Bearer [hidden]');
  });
});

describe('removing secrets from feedback: common .env and JSON forms', () => {
  it('replaces a prefixed .env name (DB_PASSWORD=, GITHUB_TOKEN=, MY_API_KEY=)', () => {
    const r = removeSecrets('the .env had DB_PASSWORD=hunter2 and GITHUB_TOKEN=abc123 and MY_API_KEY=xyz789');
    expect(r.text).not.toContain('hunter2');
    expect(r.text).not.toContain('abc123');
    expect(r.text).not.toContain('xyz789');
    expect(r.removed).toBe(3);
  });

  it('replaces a JSON-quoted password and token ("password": "hunter2")', () => {
    const r = removeSecrets('appsettings had {"password": "hunter2", "token": "abc123"}');
    expect(r.text).not.toContain('hunter2');
    expect(r.text).not.toContain('abc123');
    expect(r.removed).toBe(2);
  });
});
