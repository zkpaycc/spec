import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REQUIRED_STRICT_FLAGS,
  STRICT_FAMILY_SUBFLAGS,
  checkTsconfigs,
  findTsconfigFiles,
  resolveTscBinary,
  validateCompilerOptions,
} from './check-tsconfigs.ts';

const repoRoot = path.resolve(import.meta.dirname, '..');
const tscBin = resolveTscBinary(repoRoot);
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkpay-tsconfig-check-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('check-tsconfigs', () => {
  it('passes on the repository tsconfigs', () => {
    const result = checkTsconfigs(repoRoot, tscBin);
    expect(result.checked).toContain('tsconfig.base.json');
    expect(result.checked).toContain('tsconfig.json');
    expect(result.failures).toEqual([]);
  });

  it('rejects any required D-153 flag set to false or omitted', () => {
    const validOptions: Record<string, unknown> = Object.fromEntries(
      REQUIRED_STRICT_FLAGS.map((flag) => [flag, true]),
    );
    expect(validateCompilerOptions(validOptions)).toEqual([]);

    for (const flag of REQUIRED_STRICT_FLAGS) {
      const disabled = { ...validOptions, [flag]: false };
      const errors = validateCompilerOptions(disabled);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(flag);
    }
  });

  it('rejects any strict-family sub-flag explicitly overridden to false', () => {
    const validOptions: Record<string, unknown> = Object.fromEntries(
      REQUIRED_STRICT_FLAGS.map((flag) => [flag, true]),
    );

    for (const subflag of STRICT_FAMILY_SUBFLAGS) {
      const weakened = { ...validOptions, [subflag]: false };
      const errors = validateCompilerOptions(weakened);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(subflag);
    }
  });

  it('fails when a child tsconfig disables a D-153 flag via real tsc --showConfig', () => {
    const dir = createTempDir();
    fs.writeFileSync(path.join(dir, 'index.ts'), 'export const ok = true;\n');
    fs.writeFileSync(
      path.join(dir, 'tsconfig.base.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          noImplicitOverride: true,
          noPropertyAccessFromIndexSignature: true,
          noImplicitReturns: true,
          noFallthroughCasesInSwitch: true,
        },
      }),
    );
    fs.writeFileSync(
      path.join(dir, 'tsconfig.weak.json'),
      JSON.stringify({
        extends: './tsconfig.base.json',
        compilerOptions: {
          noUncheckedIndexedAccess: false,
          strictNullChecks: false,
        },
      }),
    );

    const result = checkTsconfigs(dir, tscBin);
    expect(result.checked).toEqual(['tsconfig.base.json', 'tsconfig.weak.json']);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.file).toBe('tsconfig.weak.json');
    expect(result.failures[0]?.errors).toHaveLength(2);
  });

  it('fails when a standalone tsconfig does not extend the strict base', () => {
    const dir = createTempDir();
    fs.writeFileSync(path.join(dir, 'index.ts'), 'export const ok = true;\n');
    fs.writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true } }),
    );

    const result = checkTsconfigs(dir, tscBin);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.errors.length).toBeGreaterThanOrEqual(6);
  });

  it('ignores node_modules and dist directories during discovery', () => {
    const dir = createTempDir();
    fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'tsconfig.json'), '{}');
    fs.writeFileSync(path.join(dir, 'dist', 'tsconfig.json'), '{}');

    expect(findTsconfigFiles(dir)).toEqual(['tsconfig.json']);
  });
});
