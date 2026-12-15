// Reviewer's probes of the data-card lint and guards.

import { describe, expect, it } from 'vitest';
import { guardReasons, lintFix, lintRead } from '../../src/core/datacard.js';

const fixWith = (change: string): string => `-- expected: 3
SELECT COUNT(*) FROM dbo.Members WHERE Status = 'Old';
SELECT Id, Status FROM dbo.Members WHERE Status = 'Old';
BEGIN TRAN;
${change};
IF @@ROWCOUNT <> 3
BEGIN
  ROLLBACK TRAN;
END
ELSE
BEGIN
  COMMIT TRAN;
END`;

describe('review probes', () => {
  it('refuses an UPDATE whose only WHERE is inside a subquery (it changes every row)', () => {
    const reasons = lintFix(fixWith('UPDATE dbo.Members SET Status = (SELECT TOP 1 Name FROM dbo.Statuses WHERE Id = 5)'));
    expect(reasons).toContain('UPDATE with no WHERE would change every row');
  });

  it('data-guards neverQuery refuses a table named with double-quoted identifiers', () => {
    expect(guardReasons('SELECT TOP 10 Id FROM "dbo"."Customers"', { neverQuery: ['dbo.Customers'] })).toEqual([
      'dbo.Customers is in data-guards.json neverQuery: no data card may query it',
    ]);
  });

  it('refuses SELECT * of a whole table when the only WHERE is in a subquery in the column list', () => {
    expect(lintRead('SELECT *, (SELECT COUNT(*) FROM dbo.Orders o WHERE o.MemberId = m.Id) AS n FROM dbo.Members m')).not.toEqual([]);
  });

  it("refuses a @@ROWCOUNT check that does not come straight after the UPDATE (it reads another statement's count)", () => {
    const sql = fixWith("UPDATE dbo.Members SET Status = 'Archived' WHERE Status = 'Old';\nSELECT Id, Status FROM dbo.Members WHERE Status = 'Archived'");
    expect(lintFix(sql)).not.toEqual([]);
  });

  it('still accepts a WHERE of its own beside a subquery, and a bounded SELECT * with a subquery', () => {
    expect(lintFix(fixWith("UPDATE dbo.Members SET Status = (SELECT TOP 1 Name FROM dbo.Statuses WHERE Id = 5) WHERE Status = 'Old'"))).toEqual([]);
    expect(lintRead("SELECT *, (SELECT COUNT(*) FROM dbo.Orders o WHERE o.MemberId = m.Id) AS n FROM dbo.Members m WHERE m.Status = 'Old'")).toEqual([]);
    expect(lintRead('SELECT TOP (10) *, (SELECT 1) AS n FROM dbo.Members')).toEqual([]);
  });
});
