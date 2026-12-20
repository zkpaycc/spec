import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import canonicalize from 'canonicalize';
import { describe, expect, it } from 'vitest';
import { buildSnapshot } from './build-snapshot.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const VALID_FIXTURES = path.join(REPO_ROOT, 'registry', 'fixtures', 'valid');
const DUMMY_SHA = '0123456789abcdef0123456789abcdef01234567';

describe('build-snapshot (ARCH-04)', () => {
  it('assembles RFC 8785 JCS canonical JSON with no trailing newline from valid fixtures', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkpay-snap-'));
    try {
      const built = buildSnapshot({
        tag: 'registry-v0.1.0-next.0',
        commit: DUMMY_SHA,
        dataDir: VALID_FIXTURES,
        outDir,
      });

      const fileBytes = fs.readFileSync(path.join(outDir, 'snapshot.json'), 'utf8');
      expect(fileBytes).toBe(built.snapshotJson);
      expect(fileBytes.endsWith('\n')).toBe(false);
      expect(canonicalize(JSON.parse(fileBytes))).toBe(fileBytes);
      expect(fs.readFileSync(path.join(outDir, 'snapshot.sha256'), 'utf8').trim()).toBe(
        built.sha256,
      );
      expect(built.counts.networks).toBe(7);
      expect(built.counts.assets).toBe(3);
      expect(built.counts.schemeDeployments).toBe(2);
      expect(built.counts.webhookSigners).toBe(1);

      // Also verify real registry/data assembles cleanly into a canonical snapshot!
      const liveBuilt = buildSnapshot({
        tag: 'registry-v0.1.0-next.0',
        commit: DUMMY_SHA,
      });
      expect(liveBuilt.counts.networks).toBe(23);
      expect(liveBuilt.counts.assets).toBeGreaterThanOrEqual(50);
      expect(liveBuilt.counts.schemeDeployments).toBe(19);
      expect(liveBuilt.snapshotJson.endsWith('\n')).toBe(false);
      expect(canonicalize(JSON.parse(liveBuilt.snapshotJson))).toBe(liveBuilt.snapshotJson);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('refuses a stable registry-vX.Y.Z tag when a placeholder remains on an active network', () => {
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'zkpay-snap-tbd-'));
    try {
      fs.cpSync(VALID_FIXTURES, tmpData, { recursive: true });
      // Inject a TBD placeholder into an asset on active network eip155:8453
      const assetPath = path.join(tmpData, 'assets', 'eip155-usdc.json');
      const asset = JSON.parse(fs.readFileSync(assetPath, 'utf8')) as Record<string, unknown>;
      asset['sweepThreshold'] = 'TBD-EVM-08';
      fs.writeFileSync(assetPath, JSON.stringify(asset, null, 2), 'utf8');

      // Prerelease tag succeeds
      const pre = buildSnapshot({
        tag: 'registry-v0.1.0-next.1',
        commit: DUMMY_SHA,
        dataDir: tmpData,
      });
      expect(pre.sha256).toMatch(/^[0-9a-f]{64}$/);

      // Stable tag refuses
      expect(() =>
        buildSnapshot({
          tag: 'registry-v0.1.0',
          commit: DUMMY_SHA,
          dataDir: tmpData,
        }),
      ).toThrow(/TBD-EVM-08/);
    } finally {
      fs.rmSync(tmpData, { recursive: true, force: true });
    }
  });
});
