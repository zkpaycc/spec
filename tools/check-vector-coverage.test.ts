import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RULES_WITHOUT_VECTOR, checkVectorCoverage } from './check-vector-coverage.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SPEC = path.join(REPO_ROOT, 'id', 'SPEC.md');
const VECTORS = path.join(REPO_ROOT, 'vectors', 'format');

describe('checkVectorCoverage', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'zkpay-vector-coverage-'));
    cpSync(VECTORS, dir, { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function replaceRule(from: string, to: string): void {
    const file = path.join(dir, 'reject-text.json');
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll(`"rule": "${from}"`, `"rule": "${to}"`));
  }

  it('finds a reject vector for every rule in SPEC.md', () => {
    expect(checkVectorCoverage(SPEC, VECTORS)).toEqual([]);
  });

  it('reports a rule that lost its only vector', () => {
    replaceRule('T4', 'T1');

    expect(checkVectorCoverage(SPEC, dir)).toEqual(['SPEC.md rule T4 has no reject vector']);
  });

  it('reports a vector for a rule that SPEC.md does not have', () => {
    replaceRule('T4', 'T99');

    expect(checkVectorCoverage(SPEC, dir)).toContain('rule T99 is not in SPEC.md');
  });

  it('reports an exception for a rule that has a vector', () => {
    const exceptions = { ...RULES_WITHOUT_VECTOR, T4: 'stale' };

    expect(checkVectorCoverage(SPEC, VECTORS, exceptions)).toEqual([
      'rule T4 has a vector and must leave the exceptions',
    ]);
  });
});
