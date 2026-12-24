import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FAMILIES,
  TERMS,
  checkAppendOnly,
  checkIdRegistries,
  parseCsv,
  type CsvRegistry,
} from './check-id-registries.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const families = readFileSync(path.join(REPO_ROOT, FAMILIES.file), 'utf8');
const terms = readFileSync(path.join(REPO_ROOT, TERMS.file), 'utf8');
const ESCAPE_ROW = '0xff,escape,escape,none\n';

function appendOnlyErrors(registry: CsvRegistry, before: string, after: string): string[] {
  const head = parseCsv(registry, after);
  expect(head.errors).toEqual([]);
  return checkAppendOnly(registry, parseCsv(registry, before).rows, head.rows);
}

describe('parseCsv', () => {
  it('accepts the committed registries', () => {
    expect(parseCsv(FAMILIES, families).errors).toEqual([]);
    expect(parseCsv(TERMS, terms).errors).toEqual([]);
  });

  it.each([
    ['CRLF line endings', families.replaceAll('\n', '\r\n')],
    ['a missing final newline', families.trimEnd()],
    ['another header', families.replace('code,', 'id,')],
    ['a blank line', `${families}\n`],
    ['a quoted cell', families.replace('eip155', '"eip155"')],
    ['a cell with a space', families.replace('eip155', 'eip 155')],
    ['a missing cell', families.replace(',uint:1-32', '')],
    ['an uppercase code', families.replace('0x0a', '0x0A')],
    ['a duplicated code', families.replace('0x02', '0x01')],
    ['codes out of order', families.replace('0x02', '0x09')],
    ['a four digit code below 0x0100', `${families}0x00ff,bad,later,draft\n`],
    ['an unknown status', families.replace('experimental', 'someday')],
    ['an escape status on a normal code', families.replace('later', 'escape')],
    ['an inverted size range', families.replace('uint:1-32', 'uint:32-1')],
    ['a ranged byte length', families.replace('bytes:32', 'bytes:1-32')],
    ['a reserved family with an encoding', families.replace('bip122,reserved,none', 'bip122,reserved,draft')],
    ['a launch family without an encoding', families.replace('solana,launch,bytes:32', 'solana,launch,draft')],
    ['an edited 0x00 row', families.replace('0x00,-,reserved', '0x00,-,later')],
    ['an edited 0xff row', families.replace('0xff,escape,', '0xff,ext,')],
  ])('rejects %s', (_case, raw) => {
    expect(parseCsv(FAMILIES, raw).errors).not.toEqual([]);
  });

  it.each([
    ['0x04,memo,core,utf8', 'core'],
    ['0x80,min_conf,optional,uint:1-4', 'optional'],
    ['0x7f,last,must-understand,bytes', 'must-understand'],
  ])('rejects the term %s outside its range', (row, range) => {
    expect(parseCsv(TERMS, `${terms}${row}\n`).errors).toEqual([
      `id/terms.csv:6: tag is outside range "${range}"`,
    ]);
  });

  it('rejects a range named like an object property', () => {
    expect(parseCsv(TERMS, `${terms}0x7e,foo,constructor,bytes\n`).errors).toEqual([
      'id/terms.csv:6: invalid range "constructor"',
    ]);
  });
});

describe('checkAppendOnly', () => {
  it('allows a new family, a new status and a finalized network_ref', () => {
    const after = families
      .replace('0x06,aptos,later,draft', '0x06,aptos,launch,uint:1-1')
      .replace('0x0c,algorand,reserved,none', '0x0c,algorand,experimental,draft')
      .replace(ESCAPE_ROW, `0x0e,flow,later,draft\n${ESCAPE_ROW}0x0100,nextchain,later,draft\n`);

    expect(appendOnlyErrors(FAMILIES, families, after)).toEqual([]);
  });

  it.each([
    ['a renamed family', '0x01,eip155,', '0x01,evm,'],
    ['a renumbered family', '0x0d,bip122,', '0x0e,bip122,'],
    ['a changed network_ref', 'launch,bytes:32', 'launch,bytes:16'],
    ['a removed family', '0x0d,bip122,reserved,none\n', ''],
    ['a removed escape row', ESCAPE_ROW, ''],
  ])('refuses %s', (_case, before, after) => {
    expect(appendOnlyErrors(FAMILIES, families, families.replace(before, after))).toHaveLength(1);
  });

  it('allows a new term', () => {
    const after = `${terms}0x04,note,optional,utf8\n0x80,min_conf,must-understand,uint:1-4\n`;

    expect(appendOnlyErrors(TERMS, terms, after)).toEqual([]);
  });

  it.each([
    ['a renamed term', 'amount', 'quantity'],
    ['a changed value encoding', 'uint:1-8', 'uint:1-16'],
    ['a removed term', '0x03,quote_expiry,core,uint:1-8\n', ''],
  ])('refuses %s', (_case, before, after) => {
    expect(appendOnlyErrors(TERMS, terms, terms.replace(before, after))).toHaveLength(1);
  });
});

describe('checkIdRegistries', () => {
  let repo: string;

  function git(...args: string[]): void {
    const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.com'];
    execFileSync('git', [...identity, '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' });
  }

  function writeRegistries(familiesCsv: string): void {
    mkdirSync(path.join(repo, 'id'), { recursive: true });
    writeFileSync(path.join(repo, FAMILIES.file), familiesCsv);
    writeFileSync(path.join(repo, TERMS.file), terms);
  }

  beforeEach(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), 'zkpay-id-registries-'));
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'empty');
    writeRegistries(families);
    git('add', '.');
    git('commit', '-q', '-m', 'registries');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('refuses an edit of a row that the base commit has', () => {
    writeRegistries(families.replace('0x01,eip155,', '0x01,evm,'));

    expect(checkIdRegistries(repo, 'HEAD')).toEqual([
      'id/families.csv:3: name of "0x01" changed from "eip155" to "evm"',
    ]);
  });

  it('passes when the base commit has no registries yet', () => {
    expect(checkIdRegistries(repo, 'HEAD^')).toEqual([]);
  });

  it('fails when the base commit does not exist', () => {
    expect(() => checkIdRegistries(repo, 'missing-ref')).toThrow();
  });
});
