import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createRegistryValidators,
  validateRegistry,
  validateRegistryDataDir,
  type RegistryEntryKind,
} from './validate-registry.ts';

type JsonObject = Record<string, unknown>;

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DATA_DIR = path.join(REPO_ROOT, 'registry', 'data');

function readData(file: string): JsonObject {
  return JSON.parse(readFileSync(path.join(DATA_DIR, file), 'utf8')) as JsonObject;
}

const network = readData('networks/eip155-base.json');
const asset = readData('assets/eip155-base-usdc.json');
const deployment = readData('scheme-deployments/eip155-base-sepolia-1.json');
const plannedDeployment = readData('scheme-deployments/eip155-base-1.json');
const finality = { kind: 'tag', value: 'final', reorgWindow: 1 };

describe('createRegistryValidators', () => {
  const validators = createRegistryValidators();

  function pointersOf(kind: RegistryEntryKind, entry: unknown): string[] {
    return validators.validate(kind, entry, 'entry.json').map(({ pointer }) => pointer);
  }

  it.each([
    ['eip155', 'eip155:8453', '0x2105'],
    ['tron', 'tron:728126428', '0x2b6653dc'],
    [
      'solana',
      'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      '0x45296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef0',
    ],
    ['tvm', 'tvm:-239', '0xffffff11'],
    ['sui', 'sui:mainnet', '0x35834a8a'],
    ['near', 'near:mainnet', '0x6d61696e6e6574'],
  ])('accepts a %s network whose caip2 agrees with its networkRef', (family, caip2, networkRef) => {
    expect(pointersOf('network', { ...network, family, caip2, networkRef, finality })).toEqual([]);
  });

  it.each([
    ['eip155', 'eip155:1', '0x2105'],
    ['tron', 'tron:1', '0x2b6653dc'],
    ['solana', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', `0x${'11'.repeat(32)}`],
    ['tvm', 'tvm:-3', '0xffffff11'],
    ['near', 'near:testnet', '0x6d61696e6e6574'],
  ])('refuses a %s network whose caip2 names another chain', (family, caip2, networkRef) => {
    expect(pointersOf('network', { ...network, family, caip2, networkRef })).toEqual(['/caip2']);
  });

  it('accepts families, finality kinds, standards and statuses it does not know', () => {
    const caip2 = 'cosmos:cosmoshub-4';
    const futureNetwork = {
      ...network,
      caip2,
      family: 'cosmos',
      networkRef: '0x636f736d6f736875622d34',
      finality: { ...finality, kind: 'tendermint-commit' },
    };

    expect(pointersOf('network', futureNetwork)).toEqual([]);
    expect(
      pointersOf('asset', { ...asset, id: `${caip2}/ics20:uatom`, network: caip2, standard: 'ics20', contract: 'uatom' }),
    ).toEqual([]);
    expect(pointersOf('scheme-deployment', { ...deployment, status: 'paused' })).toEqual([]);
  });

  it('accepts placeholders while a deployment is planned', () => {
    expect(pointersOf('scheme-deployment', plannedDeployment)).toEqual([]);
  });

  it.each<[string, RegistryEntryKind, JsonObject, string]>([
    ['an RPC URL field', 'network', { ...network, rpcUrl: 'https://rpc.example' }, '/rpcUrl'],
    ['an API key field', 'network', { ...network, fees: { apiKey: 'x' } }, '/fees/apiKey'],
    ['a secret field', 'asset', { ...asset, private_key: 'x' }, '/private_key'],
    [
      'an explorer template without {hash}',
      'network',
      { ...network, explorers: [{ base: 'https://basescan.org', tx: '/tx', address: '/address/{address}' }] },
      '/explorers/0/tx',
    ],
    ['a zero reorg window', 'network', { ...network, finality: { ...finality, reorgWindow: 0 } }, '/finality/reorgWindow'],
    ['a data URI logo', 'asset', { ...asset, logo: 'data:image/png;base64,AAAA' }, '/logo'],
    ['an inline SVG logo', 'asset', { ...asset, logo: '<svg></svg>' }, '/logo'],
    ['a placeholder on an active deployment', 'scheme-deployment', { ...deployment, anchor: 'TBD-EVM-09' }, '/anchor'],
    [
      'a public RPC URL with a key in its query',
      'public-rpcs',
      { networks: { 'eip155:8453': ['https://rpc.example/?api_key=x', 'https://rpc.example'] } },
      '/networks/eip155:8453/0',
    ],
  ])('refuses %s', (_case, kind, entry, pointer) => {
    expect(pointersOf(kind, entry)).toContain(pointer);
  });
});

describe('validateRegistry', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'zkpay-registry-'));
    for (const dir of ['schemes', 'registry/data']) {
      cpSync(path.join(REPO_ROOT, dir), path.join(root, dir), { recursive: true });
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeData(file: string, content: unknown): void {
    writeFileSync(path.join(root, 'registry', 'data', file), JSON.stringify(content));
  }

  it('accepts the committed registry', () => {
    expect(validateRegistry().failures).toEqual([]);
  });

  it('refuses an anchor that differs from the scheme record', () => {
    writeData('scheme-deployments/eip155-base-sepolia-1.json', {
      ...deployment,
      anchor: `0x${'11'.repeat(20)}`,
    });

    expect(validateRegistry(root).failures).toMatchObject([{ pointer: '/anchor' }]);
  });

  it('names the webhook signer that is invalid', () => {
    writeData('webhook-signers.json', [{ address: 'not-an-address' }]);

    const { failures } = validateRegistryDataDir(path.join(root, 'registry', 'data'));

    expect(failures.map(({ pointer }) => pointer)).toContain('/0/address');
  });

  it('refuses a file it does not recognize', () => {
    writeData('wallets.json', {});

    expect(validateRegistry(root).failures).toMatchObject([{ file: 'wallets.json' }]);
  });
});
