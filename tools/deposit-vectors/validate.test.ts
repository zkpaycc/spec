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

type Publishes = Readonly<Record<string, string>>;

interface SuiVectors {
  readonly cases: {
    readonly name: string;
    readonly chainRead: { readonly getPublishTransaction: Publishes };
  }[];
}

interface SuiRecord {
  readonly deployments: { package_id: string }[];
  readonly artifacts: { sha256: string }[];
}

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
      hexToBytes('ce00271f04389e6a20b228fb740ee9d5c7f45eb0'),
      hexToBytes('73d9659907f50f0142f5c6cecd1d9802bcedd0b8'),
      hexToBytes('42d292867d72859f833c2b05e34c821482f9d5af'),
      hexToBytes('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'),
    );
    expect(evmDerived.address).toBe('0xFA332c5038048de7B7C6F9e86590B9E7d39f9b3f');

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

  describe('with another recorded Sui publish', () => {
    const committedDir = path.join(REPO_ROOT, 'vectors', 'deposit');
    const suiFile = path.join('sui-1', 'sui_testnet.json');
    const readVectors = (dir: string): SuiVectors =>
      JSON.parse(readFileSync(path.join(dir, suiFile), 'utf8')) as SuiVectors;
    const { cases } = readVectors(committedDir);
    const ours = cases.findIndex(({ name }) => name === 'native-coin-no-terms');
    const foreign = cases.findIndex(({ name }) => name === 'foreign-package-refused');
    const readPublish = (index: number): readonly [string, string] =>
      Object.entries(cases[index]?.chainRead.getPublishTransaction ?? {})[0] ?? ['', ''];
    const [ourPackage, ourPublish] = readPublish(ours);
    const [foreignPackage, foreignPublish] = readPublish(foreign);
    const withOneMoreByte = Buffer.concat([Buffer.from(ourPublish, 'base64'), Buffer.of(0)]);
    let depositDir: string;

    beforeEach(() => {
      depositDir = mkdtempSync(path.join(os.tmpdir(), 'zkpay-deposit-vectors-'));
      cpSync(committedDir, depositDir, { recursive: true });
    });

    afterEach(() => {
      rmSync(depositDir, { recursive: true, force: true });
    });

    it.each<[string, number, Publishes]>([
      ['our own publish with one more byte', ours, { [ourPackage]: withOneMoreByte.toString('base64') }],
      ['a foreign case without a publish', foreign, {}],
      ['a foreign case with garbage', foreign, { [foreignPackage]: 'AAAA' }],
      ['a foreign case that names another package', foreign, { [ourPackage]: foreignPublish }],
      ['a foreign case with our own publish', foreign, { [ourPackage]: ourPublish }],
    ])('refuses %s', (_case, index, publishes) => {
      const vectors = readVectors(depositDir);
      Object.assign(vectors.cases[index]?.chainRead ?? {}, { getPublishTransaction: publishes });
      writeFileSync(path.join(depositDir, suiFile), JSON.stringify(vectors));

      const { failures } = validateDepositVectors({ depositDir });

      expect(failures.map(({ pointer }) => pointer)).toEqual([
        `/cases/${String(index)}/chainRead/getPublishTransaction`,
      ]);
    });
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

    it.each(['eip155-1', 'solana-1', 'sui-1'])('names the files of a scheme without a record: %s', (scheme) => {
      rmSync(path.join(repoRoot, 'schemes', `${scheme}.json`));

      const { failures } = validateDepositVectors({ repoRoot, depositDir });

      expect(failures.length).toBeGreaterThan(0);
      for (const { file, pointer } of failures) {
        expect(path.basename(path.dirname(file))).toBe(scheme);
        expect(pointer).toBe('/scheme');
      }
    });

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

    it.each<[string, (record: SuiRecord) => void]>([
      [
        'package is not the recorded one',
        ({ deployments }) => {
          for (const deployment of deployments) deployment.package_id = `0x${'11'.repeat(32)}`;
        },
      ],
      [
        'code does not give the recorded modules.json',
        ({ artifacts }) => {
          for (const artifact of artifacts) artifact.sha256 = '11'.repeat(32);
        },
      ],
    ])('refuses Sui vectors whose %s', (_name, change) => {
      changeRecord('sui-1', change);

      const { failures } = validateDepositVectors({ repoRoot, depositDir });

      expect(failures.length).toBeGreaterThan(0);
      expect(new Set(failures.map(({ pointer }) => pointer.replace(/\d+/, 'n')))).toEqual(
        new Set(['/cases/n/chainRead/getPublishTransaction']),
      );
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
