import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkSchemeDeployments } from './check-scheme-deployments.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SCHEME = 'schemes/sui-1.json';
const REGISTRY_ENTRY = 'registry/data/scheme-deployments/sui-testnet-1.json';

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

  it('accepts the committed scheme records and registry entries', () => {
    expect(checkSchemeDeployments(REPO_ROOT)).toEqual([]);
  });

  it.each([
    ['anchor', 'anchor'],
    ['package_id', 'packageId'],
    ['deploy_tx', 'deployTx'],
    ['deploy_block', 'deployBlock'],
    ['treasury', 'treasury'],
  ])('reports a deployment whose %s differs from the registry', (schemeField, registryField) => {
    edit(SCHEME, (record) => {
      const [deployment] = record['deployments'] as JsonObject[];
      return { ...record, deployments: [{ ...deployment, [schemeField]: 'changed' }] };
    });

    expect(checkSchemeDeployments(root)).toMatchObject([
      { file: REGISTRY_ENTRY, pointer: `/${registryField}` },
    ]);
  });

  it('reports a package id that only the scheme record has', () => {
    edit(REGISTRY_ENTRY, (entry) => ({ ...entry, packageId: undefined }));

    expect(checkSchemeDeployments(root)).toMatchObject([
      { file: REGISTRY_ENTRY, pointer: '/packageId' },
    ]);
  });

  it('reports a registry entry without a deployment in the scheme record', () => {
    edit(SCHEME, (record) => ({ ...record, deployments: [] }));

    expect(checkSchemeDeployments(root)).toMatchObject([
      { file: REGISTRY_ENTRY, pointer: '/caip2' },
    ]);
  });

  it('checks every entry of a registry file that holds a list', () => {
    edit(REGISTRY_ENTRY, (entry) => [entry, { ...entry, anchor: 'changed' }]);

    expect(checkSchemeDeployments(root)).toMatchObject([
      { file: REGISTRY_ENTRY, pointer: '/anchor' },
    ]);
  });

  it('reports a deployment that the registry still lists as planned', () => {
    edit(REGISTRY_ENTRY, (entry) => ({ ...entry, status: 'planned' }));

    expect(checkSchemeDeployments(root)).toMatchObject([
      { file: SCHEME, pointer: '/deployments/0' },
    ]);
  });
});
