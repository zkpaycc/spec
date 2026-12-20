import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkFamiliesAppendOnly,
  checkTermsAppendOnly,
  parseFamiliesCsv,
  parseTermsCsv,
  validateRegistries,
} from './check-registries.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'check-registries.mjs');
const REAL_FAMILIES = readFileSync(path.join(REPO_ROOT, 'id', 'families.csv'), 'utf8');
const REAL_TERMS = readFileSync(path.join(REPO_ROOT, 'id', 'terms.csv'), 'utf8');

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'zkpay-spec-registries-'));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'zkpay-test',
      GIT_AUTHOR_EMAIL: 'test@zkpay.cc',
      GIT_COMMITTER_NAME: 'zkpay-test',
      GIT_COMMITTER_EMAIL: 'test@zkpay.cc',
    },
  }).trim();
}

function initTempGitRepo(): string {
  const dir = makeTempDir();
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'zkpay-test']);
  git(dir, ['config', 'user.email', 'test@zkpay.cc']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

function writeRegistries(dir: string, families: string, terms: string): void {
  const idDir = path.join(dir, 'id');
  mkdirSync(idDir, { recursive: true });
  writeFileSync(path.join(idDir, 'families.csv'), families, 'utf8');
  writeFileSync(path.join(idDir, 'terms.csv'), terms, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('check-registries CSV parsing and format validation', () => {
  it('accepts the committed id/families.csv and id/terms.csv', () => {
    const fam = parseFamiliesCsv(REAL_FAMILIES);
    const terms = parseTermsCsv(REAL_TERMS);
    expect(fam.errors).toEqual([]);
    expect(terms.errors).toEqual([]);
    expect(fam.rows.map((r) => r.code)).toContain('0x01');
    expect(fam.rows.find((r) => r.code === '0x0b')?.status).toBe('reserved');
    expect(terms.rows.map((r) => r.tag)).toEqual(['0x00', '0x01', '0x02', '0x03']);
  });

  it('rejects CRLF line endings, missing trailing LF, quotes, whitespace, and wrong headers', () => {
    expect(parseFamiliesCsv(REAL_FAMILIES.replaceAll('\n', '\r\n')).errors.length).toBeGreaterThan(
      0,
    );
    expect(parseFamiliesCsv(REAL_FAMILIES.trimEnd()).errors.length).toBeGreaterThan(0);
    expect(parseFamiliesCsv('wrong,header,here,now\n').errors.length).toBeGreaterThan(0);
    expect(
      parseFamiliesCsv('code,name,status,network_ref\n0x01,"eip155",launch,uint:1-32\n').errors
        .length,
    ).toBeGreaterThan(0);
    expect(
      parseFamiliesCsv('code,name,status,network_ref\n0x01,eip 155,launch,uint:1-32\n').errors
        .length,
    ).toBeGreaterThan(0);
  });

  it('rejects uppercase hex, unsorted codes, duplicate codes, and invalid escaped codes', () => {
    expect(
      parseFamiliesCsv('code,name,status,network_ref\n0x0A,cosmwasm,experimental,draft\n').errors
        .length,
    ).toBeGreaterThan(0);
    expect(
      parseFamiliesCsv(
        'code,name,status,network_ref\n0x02,tron,launch,uint:1-32\n0x01,eip155,launch,uint:1-32\n',
      ).errors.length,
    ).toBeGreaterThan(0);
    expect(
      parseFamiliesCsv(
        'code,name,status,network_ref\n0x01,eip155,launch,uint:1-32\n0x01,dup,launch,uint:1-32\n',
      ).errors.length,
    ).toBeGreaterThan(0);
    expect(
      parseFamiliesCsv('code,name,status,network_ref\n0x00ff,bad,later,draft\n').errors.length,
    ).toBeGreaterThan(0);
    expect(
      parseFamiliesCsv(
        `${REAL_FAMILIES}0x0100,future,later,draft\n`,
      ).errors,
    ).toEqual([]);
  });

  it('enforces term tag range bounds strictly', () => {
    expect(
      parseTermsCsv(`${REAL_TERMS}0x04,memo,core,utf8\n`).errors.some((e) =>
        e.message.includes('outside range "core"'),
      ),
    ).toBe(true);
    expect(
      parseTermsCsv(`${REAL_TERMS}0x80,min_conf,optional,uint:1-4\n`).errors.some((e) =>
        e.message.includes('outside range "optional"'),
      ),
    ).toBe(true);
    expect(
      parseTermsCsv(`${REAL_TERMS}0x7f,opt_last,must-understand,bytes\n`).errors.some((e) =>
        e.message.includes('outside range "must-understand"'),
      ),
    ).toBe(true);
    expect(
      parseTermsCsv(
        `${REAL_TERMS}0x04,memo,optional,utf8\n0x80,min_conf,must-understand,uint:1-4\n`,
      ).errors,
    ).toEqual([]);
  });
});

describe('check-registries append-only immutability rules', () => {
  it('allows appending a new family row, changing status, and finalizing draft/none network_ref', () => {
    const base = parseFamiliesCsv(REAL_FAMILIES).rows;
    const updatedRaw = REAL_FAMILIES
      .replace('0x06,aptos,later,draft', '0x06,aptos,launch,uint:1-1')
      .replace('0x0c,algorand,reserved,none', '0x0c,algorand,experimental,draft')
      .concat('0x0100,nextchain,later,draft\n');
    const head = parseFamiliesCsv(updatedRaw);
    expect(head.errors).toEqual([]);
    expect(checkFamiliesAppendOnly(base, head.rows)).toEqual([]);
  });

  it('fails when an existing family code/name/concrete network_ref is edited or a row is removed', () => {
    const base = parseFamiliesCsv(REAL_FAMILIES).rows;

    const editedName = parseFamiliesCsv(
      REAL_FAMILIES.replace('0x01,eip155,launch,uint:1-32', '0x01,evm,launch,uint:1-32'),
    ).rows;
    expect(checkFamiliesAppendOnly(base, editedName).length).toBeGreaterThan(0);

    const editedCode = parseFamiliesCsv(
      REAL_FAMILIES.replace('0x0d,bip122,reserved,none', '0x0e,bip122,reserved,none'),
    ).rows;
    expect(checkFamiliesAppendOnly(base, editedCode).length).toBeGreaterThan(0);

    const editedConcreteRef = parseFamiliesCsv(
      REAL_FAMILIES.replace('0x03,solana,launch,bytes:32', '0x03,solana,launch,bytes:16'),
    ).rows;
    expect(checkFamiliesAppendOnly(base, editedConcreteRef).length).toBeGreaterThan(0);

    const removedRow = parseFamiliesCsv(
      REAL_FAMILIES.replace('0x0d,bip122,reserved,none\n', ''),
    ).rows;
    expect(checkFamiliesAppendOnly(base, removedRow).length).toBeGreaterThan(0);
  });

  it('fails when sentinel rows 0x00 or 0xff are modified', () => {
    const base = parseFamiliesCsv(REAL_FAMILIES).rows;
    const badZero = base.map((r) => (r.code === '0x00' ? { ...r, status: 'later' } : r));
    const badEscape = base.map((r) => (r.code === '0xff' ? { ...r, name: 'ext' } : r));
    expect(checkFamiliesAppendOnly(base, badZero).length).toBeGreaterThan(0);
    expect(checkFamiliesAppendOnly(base, badEscape).length).toBeGreaterThan(0);
  });

  it('fails when an existing term tag/name/range/value is edited or removed, and passes when appended', () => {
    const base = parseTermsCsv(REAL_TERMS).rows;

    const appended = parseTermsCsv(`${REAL_TERMS}0x04,note,optional,utf8\n`).rows;
    expect(checkTermsAppendOnly(base, appended)).toEqual([]);

    const editedName = parseTermsCsv(
      REAL_TERMS.replace('0x02,amount,core,uint:1-32', '0x02,value,core,uint:1-32'),
    ).rows;
    expect(checkTermsAppendOnly(base, editedName).length).toBeGreaterThan(0);

    const editedValue = parseTermsCsv(
      REAL_TERMS.replace('0x03,quote_expiry,core,uint:1-8', '0x03,quote_expiry,core,uint:1-16'),
    ).rows;
    expect(checkTermsAppendOnly(base, editedValue).length).toBeGreaterThan(0);

    const removedRow = parseTermsCsv(
      REAL_TERMS.replace('0x03,quote_expiry,core,uint:1-8\n', ''),
    ).rows;
    expect(checkTermsAppendOnly(base, removedRow).length).toBeGreaterThan(0);
  });
});

describe('check-registries git baseline and CLI integration', () => {
  it('passes when files are missing at the baseline (first PR)', () => {
    const repo = initTempGitRepo();
    writeFileSync(path.join(repo, 'README.md'), 'init\n', 'utf8');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'init']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']);

    git(repo, ['checkout', '-b', 'feat/add-registries']);
    writeRegistries(repo, REAL_FAMILIES, REAL_TERMS);

    const res = validateRegistries({ repoRoot: repo, baseRef: baseSha });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it('enforces append-only rules via the standalone CLI against a git baseline', () => {
    const repo = initTempGitRepo();
    writeRegistries(repo, REAL_FAMILIES, REAL_TERMS);
    git(repo, ['add', 'id']);
    git(repo, ['commit', '-m', 'baseline']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']);

    // Allowed: append a family row (in sorted order) and change a status
    writeRegistries(
      repo,
      REAL_FAMILIES
        .replace('0x07,starknet,later,draft', '0x07,starknet,experimental,draft')
        .replace('0xff,escape,escape,none\n', '0x0e,flow,later,draft\n0xff,escape,escape,none\n'),
      `${REAL_TERMS}0x04,note,optional,utf8\n`,
    );
    const passRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--repo-root', repo, '--base-ref', baseSha],
      { encoding: 'utf8' },
    );
    expect(passRun.status).toBe(0);

    // Rejected: edit an existing family name
    writeRegistries(
      repo,
      REAL_FAMILIES.replace('0x01,eip155,launch,uint:1-32', '0x01,evm,launch,uint:1-32'),
      REAL_TERMS,
    );
    const failFamilyRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--repo-root', repo, '--base-ref', baseSha],
      { encoding: 'utf8' },
    );
    expect(failFamilyRun.status).toBe(1);
    expect(failFamilyRun.stderr).toContain('name changed');

    // Rejected: remove a term row
    writeRegistries(
      repo,
      REAL_FAMILIES,
      REAL_TERMS.replace('0x03,quote_expiry,core,uint:1-8\n', ''),
    );
    const failTermRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--repo-root', repo, '--base-ref', baseSha],
      { encoding: 'utf8' },
    );
    expect(failTermRun.status).toBe(1);
    expect(failTermRun.stderr).toContain('removed existing term row');
  });
});
