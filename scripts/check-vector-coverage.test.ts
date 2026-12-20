import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkVectorCoverage, EXCEPTIONS } from './check-vector-coverage.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPEC_PATH = path.join(REPO_ROOT, 'id', 'SPEC.md');
const VECTORS_DIR = path.join(REPO_ROOT, 'vectors', 'format');

function copyRejectFiles(targetDir: string): void {
  for (const name of ['reject-payload.json', 'reject-family.json', 'reject-text.json']) {
    fs.copyFileSync(path.join(VECTORS_DIR, name), path.join(targetDir, name));
  }
}

describe('check-vector-coverage (ID-06)', () => {
  it('passes against committed SPEC.md and vectors/format/*', () => {
    const result = checkVectorCoverage({ specPath: SPEC_PATH, vectorsDir: VECTORS_DIR });
    expect(result.errors).toEqual([]);
    expect(result.specRules.length).toBe(44);
    expect(result.coveredRules.length).toBe(40);
    expect(Object.keys(EXCEPTIONS).sort()).toEqual(['P10', 'P13', 'P8', 'P9']);
  });

  it('fails when the only T4 case is removed', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zkpay-vec-cov-'));
    try {
      copyRejectFiles(tmp);
      const textPath = path.join(tmp, 'reject-text.json');
      const parsed = JSON.parse(fs.readFileSync(textPath, 'utf8')) as {
        cases: Array<{ expect: { rule: string } }>;
      };
      parsed.cases = parsed.cases.filter((c) => c.expect.rule !== 'T4');
      fs.writeFileSync(textPath, JSON.stringify(parsed), 'utf8');

      const result = checkVectorCoverage({ specPath: SPEC_PATH, vectorsDir: tmp });
      expect(result.errors.some((e) => e.includes('"T4"'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('fails on an unknown rule cited in vectors or a stale exception', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zkpay-vec-cov-'));
    try {
      copyRejectFiles(tmp);
      const textPath = path.join(tmp, 'reject-text.json');
      const parsed = JSON.parse(fs.readFileSync(textPath, 'utf8')) as {
        cases: Array<{ name: string; id: string; expect: { code: string; rule: string } }>;
      };
      parsed.cases.push({
        name: 'bogus',
        id: 'zkpay1x',
        expect: { code: 'ID_TEXT_HRP', rule: 'T99' },
      });
      fs.writeFileSync(textPath, JSON.stringify(parsed), 'utf8');

      const unknownRes = checkVectorCoverage({ specPath: SPEC_PATH, vectorsDir: tmp });
      expect(unknownRes.errors.some((e) => e.includes('"T99"'))).toBe(true);

      const staleRes = checkVectorCoverage({
        specPath: SPEC_PATH,
        vectorsDir: VECTORS_DIR,
        exceptions: { ...EXCEPTIONS, T4: 'stale because T4 already has a vector' },
      });
      expect(staleRes.errors.some((e) => e.includes('EXCEPTIONS entry "T4"'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
