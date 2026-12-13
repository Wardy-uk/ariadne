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
  });

  it('is the list the report to NEURO masks by, with its own word', () => {
    expect(scrub(`k ${GH} password=x`)).toBe('k [hidden] password=[hidden]');
    expect(maskSecrets('Bearer q', '[hidden]').text).toBe('Bearer [hidden]');
  });
});
