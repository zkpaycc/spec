import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expandRegistryConfig, type RawRegistryConfig } from './load-registry.ts';
import {
  createRegistryValidators,
  validateRegistry,
  validateRegistryDataDir,
  type RegistryEntryKind,
} from './validate-registry.ts';

type JsonObject = Record<string, unknown>;

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const DATA_DIR = path.join(REPO_ROOT, 'registry', 'data');

const rawConfig = JSON.parse(readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8')) as RawRegistryConfig;
const expanded = expandRegistryConfig(rawConfig);

function requireEntry(entry: { readonly data: unknown } | undefined, label: string): JsonObject {
  if (entry === undefined) throw new Error(`Missing test fixture: ${label}`);
  return entry.data as JsonObject;
}

const network = requireEntry(expanded.networks.find(({ data }) => data.caip2 === 'eip155:8453'), 'eip155:8453');
const asset = requireEntry(
  expanded.assets.find(({ data }) => data.network === 'eip155:8453' && data.id.includes('/erc20:')),
  'eip155:8453 USDC',
);
const deployment = requireEntry(
  expanded.schemeDeployments.find(({ data }) => data.caip2 === 'eip155:84532'),
  'eip155:84532 deployment',
);
const plannedDeployment = requireEntry(
  expanded.schemeDeployments.find(({ data }) => data.caip2 === 'eip155:8453'),
  'eip155:8453 deployment',
);
const suiDeployment = requireEntry(
  expanded.schemeDeployments.find(({ data }) => data.caip2 === 'sui:testnet'),
  'sui:testnet deployment',
);
const finality = { kind: 'tag', value: 'final', reorgWindow: 1, estimatedSeconds: 2 };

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

  it('accepts non-sui/1 deployments without a treasury and sui/2 without sui/1-specific fields', () => {
    expect(
      pointersOf('scheme-deployment', {
        ...deployment,
        caip2: 'tvm:-239',
        scheme: 'tvm/1',
        treasury: undefined,
      }),
    ).toEqual([]);
    expect(
      pointersOf('scheme-deployment', {
        ...deployment,
        caip2: 'sui:testnet',
        scheme: 'sui/2',
        treasury: undefined,
      }),
    ).toEqual([]);
  });

  it('accepts an eip155 networkRef larger than 8 bytes within CAIP-2 reference length', () => {
    const bigChainBytes = `0x01${'00'.repeat(25)}`;
    const bigChainId = BigInt(bigChainBytes).toString(10);
    expect(
      pointersOf('network', {
        ...network,
        family: 'eip155',
        caip2: `eip155:${bigChainId}`,
        networkRef: bigChainBytes,
        finality,
      }),
    ).toEqual([]);
  });

  it('derives estimatedSeconds for depth finality chains and preserves explicit values on native finality chains', () => {
    const eth = requireEntry(expanded.networks.find(({ data }) => data.caip2 === 'eip155:1'), 'eip155:1');
    const base = requireEntry(expanded.networks.find(({ data }) => data.caip2 === 'eip155:8453'), 'eip155:8453');
    const bsc = requireEntry(expanded.networks.find(({ data }) => data.caip2 === 'eip155:56'), 'eip155:56');
    const sol = requireEntry(
      expanded.networks.find(({ data }) => data.caip2 === 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'),
      'solana mainnet',
    );
    const sui = requireEntry(expanded.networks.find(({ data }) => data.caip2 === 'sui:mainnet'), 'sui:mainnet');

    expect(eth['finality']).toEqual({ kind: 'depth', value: 6, reorgWindow: 64, blockTimeMs: 12000, estimatedSeconds: 72 });
    expect(base['finality']).toEqual({ kind: 'depth', value: 100, reorgWindow: 128, blockTimeMs: 200, estimatedSeconds: 20 });
    expect(bsc['finality']).toEqual({ kind: 'tag', value: 'finalized', reorgWindow: 30, blockTimeMs: 450, estimatedSeconds: 2 });
    expect(sol['finality']).toEqual({ kind: 'commitment', value: 'finalized', reorgWindow: 64, blockTimeMs: 400, estimatedSeconds: 2 });
    expect(sui['finality']).toEqual({ kind: 'checkpoint', value: null, reorgWindow: 32, blockTimeMs: 500, estimatedSeconds: 2 });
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
    ['a non-TBD network without estimatedSeconds', 'network', { ...network, finality: { kind: 'tag', value: 'final', reorgWindow: 1 } }, '/finality'],
    ['a native asset with a non-null contract', 'asset', { ...asset, standard: 'native', contract: '0x1234' }, '/contract'],
    ['a token asset with a null contract', 'asset', { ...asset, standard: 'erc20', contract: null }, '/contract'],
    ['an asset without a name', 'asset', { ...asset, name: undefined }, '/'],
    ['a placeholder on an active deployment', 'scheme-deployment', { ...deployment, anchor: 'TBD-EVM-09' }, '/anchor'],
    ['a Sui deployment without a package id', 'scheme-deployment', { ...suiDeployment, packageId: undefined }, '/packageId'],
    ['a Sui deployment without a root id', 'scheme-deployment', { ...suiDeployment, rootId: undefined }, '/rootId'],
    ['a Sui deployment without registries', 'scheme-deployment', { ...suiDeployment, registries: undefined }, '/registries'],
    [
      'a Sui deployment whose anchor is not in registries',
      'scheme-deployment',
      { ...suiDeployment, anchor: `0x${'1'.repeat(64)}` },
      '/anchor',
    ],
    [
      'a Sui deployment with a registry not derived from rootId',
      'scheme-deployment',
      { ...suiDeployment, registries: [suiDeployment['anchor'], `0x${'2'.repeat(64)}`] },
      '/registries/1',
    ],
    [
      'a treasury on Sui, where the fees stay in the contract',
      'scheme-deployment',
      { ...suiDeployment, treasury: `0x${'1'.repeat(64)}` },
      '/treasury',
    ],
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

  function writeConfig(mutate: (config: RawRegistryConfig) => unknown): void {
    const file = path.join(root, 'registry', 'data', 'config.json');
    const copy = structuredClone(rawConfig);
    writeFileSync(file, JSON.stringify(mutate(copy)));
  }

  it('accepts the committed registry', () => {
    expect(validateRegistry().failures).toEqual([]);
  });

  it('refuses an anchor that differs from the scheme record', () => {
    writeConfig((cfg) => ({
      ...cfg,
      chains: cfg.chains.map((chain) =>
        chain.id === 'base'
          ? {
              ...chain,
              networks: chain.networks.map((net) =>
                net.caip2 === 'eip155:84532'
                  ? {
                      ...net,
                      deployments: net.deployments.map((dep) => ({ ...dep, anchor: `0x${'11'.repeat(20)}` })),
                    }
                  : net,
              ),
            }
          : chain,
      ),
    }));

    expect(validateRegistry(root).failures).toMatchObject([{ pointer: expect.stringMatching(/\/anchor$/) as string }]);
  });

  it('names the webhook signer that is invalid', () => {
    writeConfig((cfg) => ({ ...cfg, webhookSigners: [{ address: 'not-an-address' }] }));

    const { failures } = validateRegistryDataDir(path.join(root, 'registry', 'data'));

    expect(failures.map(({ pointer }) => pointer)).toContain('/webhookSigners/0/address');
  });

  it('allows per-network finality and fees overrides and rejects family repeated inside a network entry', () => {
    const overridden = expandRegistryConfig({
      ...rawConfig,
      chains: rawConfig.chains.map((chain) =>
        chain.id === 'ethereum'
          ? {
              ...chain,
              networks: chain.networks.map((net, ni) =>
                ni === 0
                  ? {
                      ...net,
                      finality: { value: 12 },
                      fees: { maxFeePerGas: '500000000000' },
                    }
                  : net,
              ),
            }
          : chain,
      ),
    });
    const eth = requireEntry(overridden.networks.find(({ data }) => data.caip2 === 'eip155:1'), 'eip155:1');
    expect(eth['finality']).toEqual({ kind: 'depth', value: 12, reorgWindow: 64, blockTimeMs: 12000, estimatedSeconds: 144 });
    expect(eth['fees']).toEqual({ eip1559: true, l1FeeMethod: 'none', maxFeePerGas: '500000000000' });

    writeConfig((cfg) => ({
      ...cfg,
      chains: cfg.chains.map((chain, i) =>
        i === 0
          ? {
              ...chain,
              networks: chain.networks.map((net, ni) =>
                ni === 0 ? { ...net, family: 'eip155' } : net,
              ),
            }
          : chain,
      ),
    }));

    const { failures } = validateRegistryDataDir(path.join(root, 'registry', 'data'));
    expect(failures.length).toBeGreaterThan(0);
  });

  it('refuses depth finality with reorgWindow < value', () => {
    writeConfig((cfg) => ({
      ...cfg,
      chains: cfg.chains.map((chain) =>
        chain.id === 'base'
          ? { ...chain, finality: { ...chain.finality, reorgWindow: 50 } }
          : chain,
      ),
    }));

    const { failures } = validateRegistryDataDir(path.join(root, 'registry', 'data'));
    expect(failures.map(({ pointer }) => pointer)).toContain('/chains/1/finality/reorgWindow');
  });

  it('refuses depth finality with redundant estimatedSeconds in config.json', () => {
    writeConfig((cfg) => ({
      ...cfg,
      chains: cfg.chains.map((chain) =>
        chain.id === 'ethereum'
          ? { ...chain, finality: { ...chain.finality, estimatedSeconds: 72 } }
          : chain,
      ),
    }));

    const { failures } = validateRegistryDataDir(path.join(root, 'registry', 'data'));
    expect(failures.map(({ pointer }) => pointer)).toContain('/chains/0/finality/estimatedSeconds');
  });

  it('refuses duplicate network slugs across chains', () => {
    writeConfig((cfg) => ({
      ...cfg,
      chains: cfg.chains.map((chain) =>
        chain.id === 'base'
          ? {
              ...chain,
              networks: chain.networks.map((net, i) => (i === 0 ? { ...net, slug: 'ethereum' } : net)),
            }
          : chain,
      ),
    }));

    const { failures } = validateRegistryDataDir(path.join(root, 'registry', 'data'));
    expect(failures.map(({ pointer }) => pointer)).toContain('/chains/1/networks/0/slug');
  });

  it('refuses an extra file in registry/data/', () => {
    writeFileSync(path.join(root, 'registry', 'data', 'wallets.json'), '{}');

    expect(validateRegistry(root).failures).toMatchObject([{ file: 'wallets.json' }]);
  });
});
