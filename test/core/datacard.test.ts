// The data cards' pure rules: the request file, the read and fix lints, data-guards.json, and the pasted result.

import { describe, expect, it } from 'vitest';
import {
  FIX_AFTER_READ,
  RESULT_MAX_BYTES,
  RESULT_MAX_LINES,
  assessDataRequest,
  checkResult,
  dataCardOf,
  dataMessage,
  fixOffered,
  guardReasons,
  lintFix,
  lintRead,
  parseDataRequest,
  parseGuards,
} from '../../src/core/datacard.js';
import { type Job, createJob } from '../../src/core/job.js';

const AT = '2026-12-14T10:00:00.000Z';
const job = (over: Partial<Job> = {}): Job => ({ ...createJob({ id: 'job-1', request: 'x', kind: 'ticket', ticketKey: 'ND-1', repoPath: 'C:/r', baseBranch: 'main' }, AT), ...over });
const readRun = { at: AT, by: 'A', ticketKey: 'ND-1', kind: 'read' as const, database: 'Db', lines: 3, masked: 0, cut: false };

const FIX = `-- expected: 3
SELECT COUNT(*) FROM dbo.Members WHERE Status = 'Old';
SELECT Id, Status FROM dbo.Members WHERE Status = 'Old';
BEGIN TRAN;
UPDATE dbo.Members SET Status = 'Archived' WHERE Status = 'Old';
IF @@ROWCOUNT <> 3
BEGIN
  ROLLBACK TRAN;
  PRINT 'rolled back';
END
ELSE
BEGIN
  COMMIT TRAN;
END`;

const file = (kind: string, sql: string, extra = ''): string => `Database: Techservices\nKind: ${kind}\nWhy: ${extra || 'count the old members'}\n\n\`\`\`sql\n${sql}\n\`\`\`\n`;

describe('data-request.md (check 1)', () => {
  it('reads the database, kind, why and the fenced sql', () => {
    const r = parseDataRequest(file('read', 'SELECT TOP 5 Id FROM dbo.Members'));
    expect(r).toEqual({ database: 'Techservices', kind: 'read', why: 'count the old members', sql: 'SELECT TOP 5 Id FROM dbo.Members', expected: null });
  });

  it('allows markdown around the lines, and finds a fix\'s expected count', () => {
    const r = parseDataRequest(`**Database:** \`Techservices\`\n**Kind:** Fix\n**Why:** archive them\n\`\`\`tsql\n${FIX}\n\`\`\``);
    expect(r).toMatchObject({ database: 'Techservices', kind: 'fix', why: 'archive them', expected: 3 });
  });

  it('names what is missing', () => {
    expect(parseDataRequest('Kind: read\nWhy: x\n```sql\nSELECT 1\n```')).toEqual({ error: 'data-request.md has no Database: line' });
    expect(parseDataRequest('Database: d\nKind: maybe\nWhy: x\n```sql\nSELECT 1\n```')).toMatchObject({ error: expect.stringContaining('Kind: read or Kind: fix') });
    expect(parseDataRequest('Database: d\nKind: read\n```sql\nSELECT 1\n```')).toMatchObject({ error: expect.stringContaining('Why:') });
    expect(parseDataRequest('Database: d\nKind: read\nWhy: x\nno block')).toMatchObject({ error: expect.stringContaining('fenced sql block') });
  });
});

describe('the read lint (check 2)', () => {
  const READ_WORDS = ['INSERT INTO T VALUES (1)', 'UPDATE T SET a = 1', 'DELETE FROM T', 'MERGE T USING S ON 1=1 WHEN MATCHED THEN DELETE', 'DROP TABLE T', 'ALTER TABLE T ADD c int', 'TRUNCATE TABLE T', 'EXEC sp_who', 'EXECUTE sp_who'];

  it.each(READ_WORDS)('refuses %s, naming the keyword, in either case', (sql) => {
    const word = /^\w+/.exec(sql)?.[0] ?? '';
    for (const text of [sql, sql.toLowerCase(), `/* a note */\n-- another\n${sql}`]) {
      const reasons = lintRead(text);
      expect(reasons.length, text).toBeGreaterThan(0);
      expect(reasons.join(' ')).toContain(word);
    }
  });

  it('refuses a write hidden behind a SELECT', () => {
    expect(lintRead('SELECT 1; DELETE FROM T').join(' ')).toContain('DELETE');
    expect(lintRead('SELECT a INTO #t FROM T WHERE a = 1').join(' ')).toContain('INTO');
  });

  it('refuses SELECT * with no TOP and no WHERE, and accepts the bounded forms', () => {
    expect(lintRead('SELECT * FROM T').join(' ')).toContain('SELECT *');
    expect(lintRead('SELECT x.* FROM T x').length).toBe(1);
    expect(lintRead('select distinct * from T').length).toBe(1);
    expect(lintRead('SELECT TOP 10 * FROM T')).toEqual([]);
    expect(lintRead('SELECT TOP (10) * FROM T')).toEqual([]);
    expect(lintRead('SELECT * FROM T WHERE Id = 4')).toEqual([]);
    expect(lintRead('SELECT a, b FROM T WHERE a = 1')).toEqual([]);
    expect(lintRead('SELECT a, b FROM T')).toEqual([]);
    expect(lintRead('SELECT COUNT(*) FROM T')).toEqual([]);
    expect(lintRead('SELECT price * 2 FROM T')).toEqual([]);
    expect(lintRead('WITH c AS (SELECT Id FROM T WHERE Id > 1) SELECT COUNT(*) FROM c')).toEqual([]);
  });

  it('is not fooled by a keyword in a string literal, a comment or a bracketed column', () => {
    expect(lintRead("SELECT Id FROM T WHERE note = 'drop it; delete all'")).toEqual([]);
    expect(lintRead("SELECT Id FROM T WHERE note = 'it''s a DROP'")).toEqual([]);
    expect(lintRead('SELECT Id FROM T -- DELETE everything\nWHERE a = 1')).toEqual([]);
    expect(lintRead('SELECT Id FROM T /* UPDATE /* nested */ EXEC */ WHERE a = 1')).toEqual([]);
    expect(lintRead('SELECT UpdatedAt, DeletedBy, Updated_Date FROM T WHERE a = 1')).toEqual([]);
  });

  it('refuses a statement that is not a SELECT, and empty SQL', () => {
    expect(lintRead('USE Db').join(' ')).toContain('USE');
    expect(lintRead('-- nothing here')).toEqual(['the read card has no SQL']);
  });
});

describe('the fix lint (check 5)', () => {
  it('accepts the whole shape, in order', () => {
    expect(lintFix(FIX)).toEqual([]);
  });

  it('accepts a DELETE, a differently written check, and a declared count', () => {
    const del = FIX.replace("UPDATE dbo.Members SET Status = 'Archived'", 'DELETE FROM dbo.Members');
    expect(lintFix(del)).toEqual([]);
    const flipped = FIX.replace('IF @@ROWCOUNT <> 3', 'IF 3 != @@ROWCOUNT');
    expect(lintFix(flipped)).toEqual([]);
    const declared = FIX.replace('IF @@ROWCOUNT <> 3', 'DECLARE @n int = @@ROWCOUNT;\nIF @n <> 3');
    expect(lintFix(declared)).toEqual([]);
    expect(lintFix(FIX.replace('BEGIN TRAN;', 'BEGIN TRANSACTION;'))).toEqual([]);
  });

  const cases: [string, string, string][] = [
    ['a missing preview', FIX.replace(/^-- expected: 3\nSELECT COUNT\(\*\)[^\n]*\n/, ''), 'expected'],
    ['a missing expected count', FIX.replace('-- expected: 3\n', '-- how many\n'), 'expected'],
    ['an expected count with no number', FIX.replace('-- expected: 3\n', '-- expected: some\n'), 'expected'],
    ['a missing before-values SELECT', FIX.replace(/SELECT Id, Status[^\n]*\n/, ''), 'before-values'],
    ['the SELECTs in the wrong order', FIX.replace('-- expected: 3\n', '').replace("SELECT Id, Status FROM dbo.Members WHERE Status = 'Old';", "SELECT Id, Status FROM dbo.Members WHERE Status = 'Old';\n-- expected: 3"), 'must come first'],
    ['no transaction', FIX.replace('BEGIN TRAN;\n', ''), 'BEGIN TRAN'],
    ['the change before BEGIN TRAN', FIX.replace('BEGIN TRAN;\n', '').replace("WHERE Status = 'Old';\nIF", "WHERE Status = 'Old';\nBEGIN TRAN;\nIF"), 'before BEGIN TRAN'],
    ['no @@ROWCOUNT check', FIX.replace('IF @@ROWCOUNT <> 3', 'IF 1 <> 2'), '@@ROWCOUNT check'],
    ['a check that ignores the expected count', FIX.replace('IF @@ROWCOUNT <> 3', 'IF @@ROWCOUNT <> 4'), "doesn't compare with the expected 3"],
    ['no ROLLBACK', FIX.replace('ROLLBACK TRAN;', 'PRINT 1;'), 'ROLLBACK'],
    ['no COMMIT', FIX.replace('COMMIT TRAN;', 'PRINT 2;'), 'COMMIT'],
    ['an UPDATE with no WHERE', FIX.replace("WHERE Status = 'Old';\nIF", ';\nIF'), 'no WHERE'],
    ['a DELETE with no WHERE', FIX.replace("UPDATE dbo.Members SET Status = 'Archived' WHERE Status = 'Old';", 'DELETE FROM dbo.Members;'), 'no WHERE'],
    ['no UPDATE or DELETE', FIX.replace(/UPDATE dbo\.Members SET[^\n]*\n/, ''), 'no UPDATE or DELETE'],
    ['two changes', FIX.replace('IF @@ROWCOUNT', "UPDATE dbo.Members SET Status = 'X' WHERE Id = 1;\nIF @@ROWCOUNT"), 'more than one'],
  ];
  it.each(cases)('refuses %s, with a reason of its own', (_name, sql, word) => {
    const reasons = lintFix(sql);
    expect(reasons.length).toBeGreaterThan(0);
    expect(reasons.join(' | ')).toContain(word);
  });

  it.each(['DROP TABLE dbo.Members', 'TRUNCATE TABLE dbo.Members', 'ALTER TABLE dbo.Members ADD c int', 'EXEC sp_who', "INSERT INTO dbo.Members (Id) VALUES (1)"])('refuses %s anywhere in a fix, even a valid one', (extra) => {
    const word = /^\w+/.exec(extra)?.[0] ?? '';
    for (const sql of [`${extra};\n${FIX}`, FIX.replace('COMMIT TRAN;', `COMMIT TRAN;\n${extra};`), `${extra.toLowerCase()};\n${FIX}`]) {
      expect(lintFix(sql).join(' ')).toContain(`${word} is not allowed in a fix card`);
    }
  });

  it('is not fooled by a keyword in a string or comment', () => {
    expect(lintFix(FIX.replace("'Archived'", "'drop; truncate'") + '\n-- INSERT later')).toEqual([]);
  });
});

describe('data-guards.json neverQuery (check 6)', () => {
  const guards = { neverQuery: ['dbo.Customers'] };

  it.each(['SELECT TOP 5 Id FROM Customers', 'SELECT Id FROM dbo.Customers WHERE a = 1', 'SELECT Id FROM [dbo].[Customers] WHERE a = 1', 'select id from DBO.CUSTOMERS where a = 1', 'SELECT c.Id FROM Db.dbo.Customers c WHERE a = 1'])('refuses %s, naming the table', (sql) => {
    const reasons = guardReasons(sql, guards);
    expect(reasons).toEqual(['dbo.Customers is in data-guards.json neverQuery: no data card may query it']);
  });

  it('refuses a fix that touches it, and a request of either kind through assessDataRequest', () => {
    const fix = FIX.replaceAll('dbo.Members', '[dbo].[Customers]');
    expect(guardReasons(fix, guards).length).toBe(1);
    const read = assessDataRequest(file('read', 'SELECT TOP 1 Id FROM Customers'), guards, true);
    expect(read).toEqual({ refused: [expect.stringContaining('dbo.Customers')] });
    const asFix = assessDataRequest(file('fix', fix), guards, true);
    expect(asFix).toEqual({ refused: [expect.stringContaining('dbo.Customers')] });
  });

  it('lets another table through, and a guard with a schema or brackets works as written', () => {
    expect(guardReasons('SELECT TOP 1 Id FROM dbo.CustomerNotes', guards)).toEqual([]);
    expect(guardReasons('SELECT TOP 1 Id FROM Members', guards)).toEqual([]);
    expect(guardReasons('SELECT TOP 1 Id FROM Customers', { neverQuery: ['[Customers]'] })).toHaveLength(1);
    expect(guardReasons("SELECT TOP 1 Id FROM Members WHERE note = 'Customers'", guards)).toEqual([]);
  });

  it('reads the file: none is no guards, a list is the guards, anything else is refused, never "no guards"', () => {
    expect(parseGuards('{}')).toEqual({ neverQuery: [] });
    expect(parseGuards('{ "neverQuery": ["dbo.Customers", " Payments "] }')).toEqual({ neverQuery: ['dbo.Customers', 'Payments'] });
    expect(parseGuards('{ nope')).toEqual({ error: 'data-guards.json is not valid JSON' });
    expect(parseGuards('[]')).toHaveProperty('error');
    expect(parseGuards('{ "neverQuery": "dbo.Customers" }')).toHaveProperty('error');
    expect(parseGuards('{ "neverQuery": [1] }')).toHaveProperty('error');
  });

  it('holds only neverQuery, so it can never hold a credential (check 10)', () => {
    for (const key of ['password', 'token', 'connectionString', 'server', 'anything']) {
      const r = parseGuards(JSON.stringify({ neverQuery: [], [key]: 'hunter2-not-printed' }));
      expect(r).toHaveProperty('error');
      expect(JSON.stringify(r)).toContain(key);
      expect(JSON.stringify(r)).not.toContain('hunter2');
    }
  });
});

describe('which requests are taken (check 3)', () => {
  it('a fix is offered only once a read has been answered in the job', () => {
    expect(fixOffered(job())).toBe(false);
    expect(fixOffered(job({ dataRuns: [] }))).toBe(false);
    expect(fixOffered(job({ dataRuns: [{ ...readRun, kind: 'fix' }] }))).toBe(false);
    expect(fixOffered(job({ dataRuns: [readRun] }))).toBe(true);
  });

  it('refuses a fix with none, saying a read comes first, and takes it after one', () => {
    expect(assessDataRequest(file('fix', FIX), { neverQuery: [] }, false)).toEqual({ refused: [FIX_AFTER_READ] });
    expect(assessDataRequest(file('fix', FIX), { neverQuery: [] }, true)).toMatchObject({ ok: { kind: 'fix', expected: 3 } });
  });

  it('takes a good read, and refuses a bad one with its reasons, or a request that does not parse', () => {
    expect(assessDataRequest(file('read', 'SELECT TOP 5 Id FROM T'), { neverQuery: [] }, false)).toMatchObject({ ok: { kind: 'read' } });
    expect(assessDataRequest(file('read', 'DELETE FROM T'), { neverQuery: [] }, false)).toEqual({ refused: [expect.stringContaining('DELETE')] });
    expect(assessDataRequest('nothing', { neverQuery: [] }, false)).toEqual({ refused: [expect.stringContaining('Database:')] });
  });
});

describe('the card (check 4)', () => {
  it('words a fix differently from a read', () => {
    const read = dataCardOf({ kind: 'data-request', request: 'read', database: 'D', why: 'w', sql: 's' });
    const fix = dataCardOf({ kind: 'data-request', request: 'fix', database: 'D', why: 'w', sql: 's' });
    expect(read.tone).toBe('read');
    expect(fix.tone).toBe('fix');
    expect(read.heading).toBe('Run this read query');
    expect(fix.heading).toContain('FIX');
    expect(read.heading).not.toContain('FIX');
  });
});

describe('a pasted result (check 7)', () => {
  const ok = (text: string) => {
    const r = checkResult(text);
    if ('refused' in r) throw new Error(`refused: ${r.refused}`);
    return r;
  };

  it('masks emails and phone numbers', () => {
    const r = ok('Id,Email,Phone\n1,jo.bloggs@example.com,+44 7700 900123\n2,a_b+c@x.co.uk,020 7946 0958');
    expect(r.text).toBe('Id,Email,Phone\n1,[email],[phone]\n2,[email],[phone]');
    expect(r.masked).toBe(4);
    expect(r.cut).toEqual([]);
    expect(r.lines).toBe(3);
  });

  it('leaves ordinary values alone', () => {
    expect(ok('Id,Name\n1,Jo').text).toBe('Id,Name\n1,Jo');
    expect(ok('Id,Name\n1,Jo').masked).toBe(0);
  });

  it('cuts to 200 lines, saying so', () => {
    const rows = Array.from({ length: 250 }, (_, i) => `row ${i}`).join('\n');
    const r = ok(rows);
    expect(r.cut).toEqual([`the first ${RESULT_MAX_LINES} of 250 lines kept`]);
    expect(r.lines).toBe(200);
    expect(r.text.split('\n')[199]).toBe('row 199');
    expect(r.text).not.toContain('row 200');
    expect(r.text).toContain('[cut: the first 200 of 250 lines kept]');
  });

  it('keeps exactly 200 lines whole', () => {
    const r = ok(Array.from({ length: 200 }, (_, i) => `r${i}`).join('\n'));
    expect(r.cut).toEqual([]);
    expect(r.lines).toBe(200);
  });

  it('cuts to 50 KB, saying so', () => {
    const r = ok(Array.from({ length: 100 }, () => 'x'.repeat(1000)).join('\n'));
    expect(r.cut).toEqual([expect.stringContaining('KB')]);
    expect(Buffer.byteLength(r.text.replace(/\n\[cut:.*\]$/, ''), 'utf8')).toBeLessThanOrEqual(RESULT_MAX_BYTES);
    expect(r.text).toContain('[cut:');
  });

  it.each([
    ['a connection string', 'Server=tcp:db.example.test,1433;Database=Techservices;User Id=sa;Password=hunter2;'],
    ['a connection string with Data Source and Pwd', 'Data Source=db;Initial Catalog=x;Pwd=hunter2'],
    ['a password= value', 'Id,Note\n1,password=hunter2'],
    ['a Bearer token', 'Authorization: Bearer abc123def456ghi789'],
    ['a GitHub key', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['an api key value', 'api_key: 9f8e7d6c5b4a'],
  ])('refuses %s whole', (_n, text) => {
    const r = checkResult(`Id,Value\n1,ok\n${text}`);
    expect(r).toHaveProperty('refused');
    expect(JSON.stringify(r)).not.toContain('hunter2');
    expect(JSON.stringify(r)).not.toContain('abc123def');
  });

  it('refuses an empty paste', () => {
    expect(checkResult('  \n ')).toEqual({ refused: 'nothing was pasted' });
  });

  it('tells the step it is live data, masked, and not to be copied on', () => {
    const m = dataMessage(ok('a@b.co\nx'));
    expect(m).toContain('live data, not test data');
    expect(m).toContain('emails and phone numbers masked');
    expect(m).toContain("don't copy it into code, tests, logs or the PR");
    expect(m).toContain('[email]');
    expect(m).toContain('1 email or phone value masked');
  });
});
