import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkReferenceIsolation,
  validateDepositVectors,
} from './validate.ts';
import {
  bytesToHex,
  deriveEip155Deposit,
  deriveSolanaDeposit,
  deriveSuiDeposit,
  hexToBytes,
} from './derive.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

describe('deposit golden vectors', () => {
  it.each(['@zkpay/core', 'viem', '@solana/kit', '@mysten/sui'])(
    'refuses a reference derivation that imports %s',
    (module) => {
      expect(checkReferenceIsolation(`import { derive } from '${module}';`)).toHaveLength(1);
    },
  );

  it('matches known formula golden vectors for eip155/1, solana/1, and sui/1', () => {
    const suiDerived = deriveSuiDeposit(
      hexToBytes('1111111111111111111111111111111111111111111111111111111111111111'),
      hexToBytes('000000000000000000000000000000000000000000000000000000000000000d'),
      hexToBytes('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'),
    );
    expect(suiDerived.address).toBe(
      '0x14d6e163835272b6c0970e2f51fa71c6a7eea849e9750089705be99b69112f95',
    );

    const evmDerived = deriveEip155Deposit(
      hexToBytes('bcf93629b2617d5cc2c624fe33faf71ad27a4676'),
      hexToBytes('37389053714d5766d5ed3c5914c65b156552518e'),
      hexToBytes('42d292867d72859f833c2b05e34c821482f9d5af'),
      hexToBytes('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'),
    );
    expect(evmDerived.address).toBe('0x4Bc43E65E986dfDc35487A194C8fB52B558F237c');

    const solDerived = deriveSolanaDeposit(
      hexToBytes('11'.repeat(32)),
      hexToBytes('22'.repeat(32)),
      hexToBytes('33'.repeat(32)),
    );
    expect(bytesToHex(solDerived.raw)).toHaveLength(64);
    expect(solDerived.bump).toBeGreaterThanOrEqual(0);
    expect(solDerived.bump).toBeLessThanOrEqual(255);
  });

  it('validates every committed deposit vector file against schema.json and reference derivations', () => {
    const res = validateDepositVectors();
    expect(res.failures).toEqual([]);
    expect(res.checkedFiles.length).toBeGreaterThanOrEqual(5);
  });

  describe('against a changed scheme record', () => {
    const depositDir = path.join(REPO_ROOT, 'vectors', 'deposit');
    let repoRoot: string;

    beforeEach(() => {
      repoRoot = mkdtempSync(path.join(os.tmpdir(), 'zkpay-deposit-vectors-'));
      cpSync(path.join(REPO_ROOT, 'schemes'), path.join(repoRoot, 'schemes'), { recursive: true });
    });

    afterEach(() => {
      rmSync(repoRoot, { recursive: true, force: true });
    });

    function changeRecord<T>(scheme: string, change: (record: T) => void): T {
      const file = path.join(repoRoot, 'schemes', `${scheme}.json`);
      const record = JSON.parse(readFileSync(file, 'utf8')) as T;
      change(record);
      writeFileSync(file, JSON.stringify(record));
      return record;
    }

    it.each([
      ['eip155-1', '0x42D292867D72859f833c2B05E34c821482f9D5aF'],
      ['solana-1', '517rjVxcxSLtAmAZorkgBqdwjNUXvjLC7bgSdc1ynZAr'],
      ['sui-1', `0x${'11'.repeat(32)}`],
    ])('refuses vectors whose anchor is not the %s deployment', (scheme, otherAnchor) => {
      const { deployments } = changeRecord<{ deployments: { anchor: string }[] }>(scheme, (record) => {
        for (const deployment of record.deployments) deployment.anchor = otherAnchor;
      });

      const { failures } = validateDepositVectors({ repoRoot, depositDir });

      expect(failures.map(({ pointer }) => pointer)).toEqual(deployments.map(() => '/anchor'));
    });

    it('refuses EVM vectors that the recorded implementation does not give', () => {
      changeRecord<{ anchor: Record<string, string> }>('eip155-1', ({ anchor }) => {
        anchor['implementation_initcode_hash'] = `0x${'11'.repeat(32)}`;
      });

      const { failures } = validateDepositVectors({ repoRoot, depositDir });

      expect(failures.length).toBeGreaterThanOrEqual(3);
      expect(new Set(failures.map(({ pointer }) => pointer.replace(/\d+/, 'n')))).toEqual(
        new Set(['/cases/n/deposit']),
      );
    });
  });
});
