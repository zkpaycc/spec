import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  RULES_WITHOUT_VECTOR,
  checkValidCoverage,
  checkVectorCoverage,
} from './check-vector-coverage.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SPEC = path.join(REPO_ROOT, 'id', 'SPEC.md');
const FAMILIES = path.join(REPO_ROOT, 'id', 'families.csv');
const VECTORS = path.join(REPO_ROOT, 'vectors', 'format');

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'zkpay-vector-coverage-'));
  cpSync(VECTORS, dir, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('checkVectorCoverage', () => {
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

describe('checkValidCoverage', () => {
  type Fields = { readonly family: number; readonly scheme: number };

  function dropCases(isDropped: (fields: Fields) => boolean): void {
    const file = path.join(dir, 'valid.json');
    const vectors = JSON.parse(readFileSync(file, 'utf8')) as { cases: { fields: Fields }[] };
    vectors.cases = vectors.cases.filter(({ fields }) => !isDropped(fields));
    writeFileSync(file, JSON.stringify(vectors));
  }

  it('finds scheme 1 and a later scheme of every launch family, and an unknown family', () => {
    expect(checkValidCoverage(FAMILIES, VECTORS)).toEqual([]);
  });

  it.each<[what: string, isDropped: (fields: Fields) => boolean, problem: string]>([
    ['scheme 1', ({ family, scheme }) => family === 8 && scheme === 1, 'near has no valid vector of scheme 1'],
    ['the later schemes', ({ family, scheme }) => family === 1 && scheme > 1, 'eip155 has no valid vector of a later scheme'],
    ['every unknown family', ({ family }) => family > 0x0d, 'there is no valid vector of an unknown family'],
  ])('reports that %s went missing', (_what, isDropped, problem) => {
    dropCases(isDropped);

    expect(checkValidCoverage(FAMILIES, dir)).toEqual([problem]);
  });
});
