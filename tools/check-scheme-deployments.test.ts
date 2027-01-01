import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkSchemeDeployments } from './check-scheme-deployments.ts';
import type { RawRegistryConfig } from './load-registry.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SCHEME = 'schemes/sui-1.json';
const CONFIG_FILE = 'registry/data/config.json';

type JsonObject = Record<string, unknown>;

describe('checkSchemeDeployments', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'zkpay-scheme-deployments-'));
    for (const dir of ['schemes', 'registry/data']) {
      cpSync(path.join(REPO_ROOT, dir), path.join(root, dir), { recursive: true });
    }
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function edit(file: string, change: (content: JsonObject) => unknown): void {
    const fullPath = path.join(root, file);
    const content = JSON.parse(readFileSync(fullPath, 'utf8')) as JsonObject;
    writeFileSync(fullPath, JSON.stringify(change(content)));
  }

  function editSuiTestnetDeployment(change: (dep: JsonObject) => JsonObject): void {
    edit(CONFIG_FILE, (raw) => {
      const cfg = raw as unknown as RawRegistryConfig;
      return {
        ...cfg,
        chains: cfg.chains.map((chain) =>
          chain.id === 'sui'
            ? {
                ...chain,
                networks: chain.networks.map((net) =>
                  net.caip2 === 'sui:testnet'
                    ? { ...net, deployments: net.deployments.map((d) => change({ ...d })) }
                    : net,
                ),
              }
            : chain,
        ),
      };
    });
  }

  it('accepts the committed scheme records and registry entries', () => {
    expect(checkSchemeDeployments(REPO_ROOT)).toEqual([]);
  });

  it.each([
    ['package_id', 'packageId'],
    ['root_id', 'rootId'],
    ['deploy_tx', 'deployTx'],
    ['deploy_block', 'deployBlock'],
    ['treasury', 'treasury'],
  ])('reports a deployment whose %s differs from the registry', (schemeField, registryField) => {
    edit(SCHEME, (record) => {
      const [deployment] = record['deployments'] as JsonObject[];
      return { ...record, deployments: [{ ...deployment, [schemeField]: 'changed' }] };
    });

    expect(checkSchemeDeployments(root)).toMatchObject([
      { file: CONFIG_FILE, pointer: expect.stringMatching(new RegExp(`/${registryField}$`)) as string },
    ]);
  });

  it('allows registry anchor to point at another shard derived from the same root', () => {
    editSuiTestnetDeployment((entry) => {
      const registries = entry['registries'] as string[];
      return { ...entry, anchor: registries[1] };
    });

    expect(checkSchemeDeployments(root)).toEqual([]);
  });

  it('reports a scheme anchor that is not Registry #0 of root_id', () => {
    edit(SCHEME, (record) => {
      const [deployment] = record['deployments'] as JsonObject[];
      return { ...record, deployments: [{ ...deployment, anchor: `0x${'22'.repeat(32)}` }] };
    });

    expect(checkSchemeDeployments(root)).toMatchObject([
      { file: CONFIG_FILE, pointer: expect.stringMatching(/\/anchor$/) as string },
    ]);
  });

  it('reports a package id that only the scheme record has', () => {
    editSuiTestnetDeployment((entry) => {
      const next = { ...entry };
      delete next['packageId'];
      return next;
    });

    expect(checkSchemeDeployments(root)).toMatchObject([
      { file: CONFIG_FILE, pointer: expect.stringMatching(/\/packageId$/) as string },
    ]);
  });

  it('reports a registry entry without a deployment in the scheme record', () => {
    edit(SCHEME, (record) => ({ ...record, deployments: [] }));

    expect(checkSchemeDeployments(root)).toMatchObject([
      { file: CONFIG_FILE, pointer: expect.stringMatching(/\/caip2$/) as string },
    ]);
  });

  it('reports a deployment that the registry still lists as planned', () => {
    editSuiTestnetDeployment((entry) => ({ ...entry, status: 'planned' }));

    expect(checkSchemeDeployments(root)).toMatchObject([
      { file: SCHEME, pointer: '/deployments/0' },
    ]);
  });
});
