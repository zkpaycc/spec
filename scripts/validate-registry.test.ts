import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  createRegistryValidators,
  validateRegistry,
  validateRegistryDataDir,
  type RegistryEntryKind,
} from './validate-registry.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const VALID_FIXTURES_DIR = path.join(REPO_ROOT, 'registry', 'fixtures', 'valid');
const INVALID_FIXTURES_DIR = path.join(REPO_ROOT, 'registry', 'fixtures', 'invalid');

function readJson(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
}

describe('registry schemas and validator (ARCH-02)', () => {
  const bundle = createRegistryValidators();

  it('validates all valid fixtures including all six families, active deployment, asset, webhook signer, snapshot, and public-rpcs', () => {
    const result = validateRegistryDataDir(VALID_FIXTURES_DIR);
    expect(result.failures).toEqual([]);
    expect(result.checkedFiles.length).toBeGreaterThanOrEqual(13);
  });

  it('accepts one example network entry for each of the six documented families', () => {
    for (const family of ['eip155', 'tron', 'solana', 'tvm', 'sui', 'near']) {
      const file = path.join(VALID_FIXTURES_DIR, 'networks', `${family}.json`);
      const failures = bundle.validate('network', readJson(file), `${family}.json`);
      expect(failures, `expected valid ${family} network fixture`).toEqual([]);
    }
  });

  it('supports open enums for future families, finality kinds, standards, and statuses without breaking validation (D-170)', () => {
    const futureNetwork = {
      caip2: 'cosmos:cosmoshub-4',
      family: 'cosmos',
      networkRef: '0x636f736d6f736875622d34',
      name: 'Cosmos Hub',
      testnet: false,
      finality: {
        kind: 'tendermint-commit',
        value: 'instant',
        reorgWindow: 4,
      },
      capabilities: {
        ibcV2: true,
      },
      explorers: [
        {
          base: 'https://www.mintscan.io',
          tx: '/cosmos/tx/{hash}',
          address: '/cosmos/address/{address}',
        },
      ],
    };
    expect(bundle.validate('network', futureNetwork, 'cosmos.json')).toEqual([]);

    const futureAsset = {
      id: 'cosmos:cosmoshub-4/ics20:uatom',
      network: 'cosmos:cosmoshub-4',
      standard: 'ics20',
      contract: 'uatom',
      decimals: 6,
      symbol: 'ATOM',
      sweepThreshold: '1000000',
    };
    expect(bundle.validate('asset', futureAsset, 'atom.json')).toEqual([]);
  });

  const invalidCases: readonly {
    readonly filename: string;
    readonly kind: RegistryEntryKind;
    readonly expectedFieldPattern: RegExp;
  }[] = [
    {
      filename: 'network-rpc-url.json',
      kind: 'network',
      expectedFieldPattern: /rpcUrl/,
    },
    {
      filename: 'network-secret-key.json',
      kind: 'network',
      expectedFieldPattern: /apiKey/,
    },
    {
      filename: 'network-eip155-caip2-mismatch.json',
      kind: 'network',
      expectedFieldPattern: /\/caip2/,
    },
    {
      filename: 'network-bad-explorer-template.json',
      kind: 'network',
      expectedFieldPattern: /\/explorers\/0\/tx/,
    },
    {
      filename: 'network-zero-reorg-window.json',
      kind: 'network',
      expectedFieldPattern: /\/finality\/reorgWindow/,
    },
    {
      filename: 'deployment-active-with-tbd.json',
      kind: 'scheme-deployment',
      expectedFieldPattern: /\/anchor/,
    },
    {
      filename: 'asset-secret-field.json',
      kind: 'asset',
      expectedFieldPattern: /private_key/,
    },
    {
      filename: 'asset-data-uri-logo.json',
      kind: 'asset',
      expectedFieldPattern: /\/logo/,
    },
    {
      filename: 'asset-inline-svg-logo.json',
      kind: 'asset',
      expectedFieldPattern: /\/logo/,
    },
    {
      filename: 'snapshot-with-wallets.json',
      kind: 'snapshot',
      expectedFieldPattern: /wallets/,
    },
    {
      filename: 'public-rpcs-with-api-key-query.json',
      kind: 'public-rpcs',
      expectedFieldPattern: /\/networks\/eip155:8453\/0/,
    },
  ];

  for (const testCase of invalidCases) {
    it(`rejects invalid fixture ${testCase.filename} naming the offending field`, () => {
      const fullPath = path.join(INVALID_FIXTURES_DIR, testCase.filename);
      const failures = bundle.validate(testCase.kind, readJson(fullPath), testCase.filename);
      expect(failures.length).toBeGreaterThan(0);
      const combined = failures.map((f) => `${f.pointer}: ${f.message}`).join('\n');
      expect(combined).toMatch(testCase.expectedFieldPattern);
    });
  }

  it('validates the live registry/data directory cleanly', () => {
    const result = validateRegistry();
    expect(result.failures).toEqual([]);
  });

  it('refuses a registry anchor that differs from the scheme record', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'zkpay-registry-'));
    onTestFinished(() => {
      rmSync(root, { recursive: true, force: true });
    });
    for (const dir of ['schemes', 'registry/data']) {
      cpSync(path.join(REPO_ROOT, dir), path.join(root, dir), { recursive: true });
    }
    const file = path.join(root, 'registry/data/scheme-deployments/sui-testnet-1.json');
    const entry = readJson(file) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...entry, anchor: `0x${'11'.repeat(32)}` }));

    expect(validateRegistry(root).failures).toMatchObject([{ pointer: '/anchor' }]);
  });
});
