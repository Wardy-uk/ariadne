// ARIADNE never touches a database: it shows SQL for a person to run and takes the pasted result. Nothing it ships
// opens a connection or keeps a credential, and nothing in the data cards' files can hold one.

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseGuards } from '../../src/core/datacard.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    return e.isDirectory() ? filesUnder(path) : [path];
  });
}

const CLIENTS = ['mssql', 'tedious', 'pg', 'mysql', 'mysql2', 'sqlite3', 'odbc', 'msnodesqlv8', 'oracledb', 'sequelize', 'typeorm', 'knex', 'better-sqlite3', 'node-sqlserver'];
const COMMANDS = [/\bsqlcmd\b/i, /\bInvoke-Sqlcmd\b/i, /System\.Data\.SqlClient/i, /Microsoft\.Data\.SqlClient/i, /\bbcp\.exe\b/i, /new\s+SqlConnection/i];

describe('nothing in ARIADNE opens a database (check 10)', () => {
  const files = ['src', 'hook', 'scripts'].flatMap((d) => filesUnder(join(ROOT, d))).filter((f) => /\.(ts|tsx|mjs|cjs|js|ps1)$/.test(f));
  const name = (f: string): string => relative(ROOT, f).split(sep).join('/');

  it('reads every source file', () => {
    expect(files.map(name)).toContain('src/core/datacard.ts');
    expect(files.length).toBeGreaterThan(50);
  });

  it('imports no database client (node:sqlite for job state is the one database, in the store)', () => {
    const importOf = (client: string) => new RegExp(`(?:from\\s+|import\\s*\\(\\s*|require\\s*\\(\\s*|import\\s+)['"](?:node:)?${client.replace('-', '\\-')}(?:/[^'"]*)?['"]`);
    const found = files.flatMap((f) => {
      const text = readFileSync(f, 'utf8');
      return CLIENTS.filter((c) => importOf(c).test(text)).map((c) => `${name(f)} imports ${c}`);
    });
    expect(found).toEqual([]);
    const sqlite = files.filter((f) => /['"]node:sqlite['"]/.test(readFileSync(f, 'utf8'))).map(name);
    expect(sqlite.every((f) => f.startsWith('src/store/'))).toBe(true);
  });

  it('runs no SQL command line tool and names no SQL client library', () => {
    // The pure rules' own file and the method's words talk about SQL; they never run it.
    const found = files.flatMap((f) => {
      const text = readFileSync(f, 'utf8');
      return COMMANDS.filter((re) => re.test(text)).map((re) => `${name(f)} names ${re.source}`);
    });
    expect(found).toEqual([]);
  });

  it('depends on no database client in package.json', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    const names = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((k) => Object.keys(pkg[k] ?? {}));
    expect(names.filter((n) => CLIENTS.includes(n) || /^@?(types\/)?(mssql|tedious|pg|mysql2?|oracledb|sequelize|typeorm|knex)$/.test(n))).toEqual([]);
  });

  it('the data cards read no setting that could hold a connection string, password or token', () => {
    for (const f of ['src/core/datacard.ts']) {
      const text = readFileSync(join(ROOT, f), 'utf8');
      // The only file it reads is data-guards.json, and parseGuards takes one key.
      expect(text).not.toMatch(/connectionString|connection_string|process\.env/);
    }
    for (const key of ['password', 'token', 'connectionString', 'connection', 'server', 'database', 'credentials', 'secret']) {
      expect(parseGuards(JSON.stringify({ neverQuery: ['dbo.T'], [key]: 'x' })), key).toHaveProperty('error');
    }
    expect(parseGuards(JSON.stringify({ neverQuery: ['dbo.T'] }))).toEqual({ neverQuery: ['dbo.T'] });
  });
});
