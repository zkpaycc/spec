import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import canonicalize from 'canonicalize';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildSnapshot } from './build-snapshot.ts';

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

  function replaceInData(from: RegExp, to: string, subdirs = ['networks', 'assets', 'scheme-deployments']): void {
    for (const subdir of subdirs) {
      for (const name of readdirSync(path.join(dataDir, subdir))) {
        const file = path.join(dataDir, subdir, name);
        writeFileSync(file, readFileSync(file, 'utf8').replaceAll(from, to));
      }
    }
  }

  it('writes every committed entry as canonical JSON next to its sha256', () => {
    const { snapshotJson, sha256, counts } = buildSnapshot({ ...PRERELEASE, outDir: dir });

    expect(counts).toEqual({
      networks: readdirSync(path.join(DATA_DIR, 'networks')).length,
      assets: readdirSync(path.join(DATA_DIR, 'assets')).length,
      schemeDeployments: readdirSync(path.join(DATA_DIR, 'scheme-deployments')).length,
      webhookSigners: 1,
    });
    expect(canonicalize(JSON.parse(snapshotJson))).toBe(snapshotJson);
    expect(readFileSync(path.join(dir, 'snapshot.json'), 'utf8')).toBe(snapshotJson);
    expect(readFileSync(path.join(dir, 'snapshot.sha256'), 'utf8')).toBe(`${sha256}\n`);
  });

  it('refuses a stable tag while a deployed network has a placeholder', () => {
    replaceInData(/"traceApi": "TBD-OPS-09"/g, '"traceApi": true');
    replaceInData(/"sweepThreshold": "\d+"/g, '"sweepThreshold": "TBD-EVM-08"', ['assets']);

    expect(() => buildSnapshot({ ...STABLE, dataDir })).toThrow(/TBD-EVM-08/);
    expect(buildSnapshot({ ...PRERELEASE, dataDir }).sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('allows a stable tag once only planned deployments have placeholders', () => {
    replaceInData(/"traceApi": "TBD-OPS-09"/g, '"traceApi": true');

    expect(buildSnapshot({ ...STABLE, dataDir }).snapshotJson).toContain('"status":"planned"');
  });

  it('refuses two files for the same asset', () => {
    cpSync(path.join(dataDir, 'assets/eip155-base-usdc.json'), path.join(dataDir, 'assets/copy.json'));

    expect(() => buildSnapshot({ ...PRERELEASE, dataDir })).toThrow(/Duplicate asset id/);
  });

  it('refuses a commit that is not a full hash', () => {
    expect(() => buildSnapshot({ ...PRERELEASE, commit: 'f28dcfd' })).toThrow(/40-hex/);
  });
});
