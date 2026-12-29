import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import canonicalize from 'canonicalize';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildSnapshot } from './build-snapshot.ts';
import { loadRegistryConfig } from './load-registry.ts';

const DATA_DIR = path.resolve(import.meta.dirname, '..', 'registry', 'data');
const PRERELEASE = { tag: 'registry-v0.1.0-next.0', commit: '0123456789abcdef0123456789abcdef01234567' };
const STABLE = { ...PRERELEASE, tag: 'registry-v0.1.0' };

describe('buildSnapshot', () => {
  let dir: string;
  let dataDir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'zkpay-snapshot-'));
    dataDir = path.join(dir, 'data');
    cpSync(DATA_DIR, dataDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function replaceInConfig(from: RegExp, to: string): void {
    const file = path.join(dataDir, 'config.json');
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll(from, to));
  }

  it('writes every committed entry as canonical JSON next to its sha256', () => {
    const loaded = loadRegistryConfig(DATA_DIR);
    const { snapshotJson, sha256, counts } = buildSnapshot({ ...PRERELEASE, outDir: dir });

    expect(counts).toEqual({
      networks: loaded.networks.length,
      assets: loaded.assets.length,
      schemeDeployments: loaded.schemeDeployments.length,
      webhookSigners: loaded.webhookSigners.length,
    });
    expect(canonicalize(JSON.parse(snapshotJson))).toBe(snapshotJson);
    expect(readFileSync(path.join(dir, 'snapshot.json'), 'utf8')).toBe(snapshotJson);
    expect(readFileSync(path.join(dir, 'snapshot.sha256'), 'utf8')).toBe(`${sha256}\n`);
  });

  it('refuses a stable tag while a deployed network has a placeholder', () => {
    replaceInConfig(/"traceApi": "TBD-OPS-09"/g, '"traceApi": true');
    replaceInConfig(/"sweepThreshold": "\d+"/g, '"sweepThreshold": "TBD-EVM-08"');

    expect(() => buildSnapshot({ ...STABLE, dataDir })).toThrow(/TBD-EVM-08/);
    expect(buildSnapshot({ ...PRERELEASE, dataDir }).sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('allows a stable tag once only planned deployments have placeholders', () => {
    replaceInConfig(/"traceApi": "TBD-OPS-09"/g, '"traceApi": true');

    expect(buildSnapshot({ ...STABLE, dataDir }).snapshotJson).toContain('"status":"planned"');
  });

  it('refuses two entries for the same asset', () => {
    const file = path.join(dataDir, 'config.json');
    const cfg = JSON.parse(readFileSync(file, 'utf8')) as {
      chains: { networks: { assets: unknown[] }[] }[];
    };
    const firstNet = cfg.chains[0]?.networks[0];
    if (firstNet === undefined) throw new Error('Expected at least one network');
    firstNet.assets.push(structuredClone(firstNet.assets[0]));
    writeFileSync(file, JSON.stringify(cfg));

    expect(() => buildSnapshot({ ...PRERELEASE, dataDir })).toThrow(/Duplicate asset id/);
  });

  it('refuses a commit that is not a full hash', () => {
    expect(() => buildSnapshot({ ...PRERELEASE, commit: 'f28dcfd' })).toThrow(/40-hex/);
  });
});
