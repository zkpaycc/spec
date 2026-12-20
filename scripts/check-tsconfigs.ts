import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_STRICT_FLAGS = [
  'strict',
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
  'noImplicitOverride',
  'noPropertyAccessFromIndexSignature',
  'noImplicitReturns',
  'noFallthroughCasesInSwitch',
] as const;

export const STRICT_FAMILY_SUBFLAGS = [
  'alwaysStrict',
  'noImplicitAny',
  'noImplicitThis',
  'strictBindCallApply',
  'strictFunctionTypes',
  'strictNullChecks',
  'strictPropertyInitialization',
  'useUnknownInCatchVariables',
] as const;

const IGNORED_DIRS = new Set([
  '.git',
  '.next',
  '.turbo',
  'build',
  'coverage',
  'dist',
  'node_modules',
]);

const TSCONFIG_PATTERN = /^tsconfig(?:\..+)?\.json$/;

export interface TsconfigFailure {
  readonly file: string;
  readonly errors: readonly string[];
}

export interface TsconfigCheckResult {
  readonly checked: readonly string[];
  readonly failures: readonly TsconfigFailure[];
}

export function findTsconfigFiles(rootDir: string): string[] {
  const results: string[] = [];

  function walk(currentDir: string): void {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          walk(path.join(currentDir, entry.name));
        }
        continue;
      }

      if (entry.isFile() && TSCONFIG_PATTERN.test(entry.name)) {
        results.push(path.relative(rootDir, path.join(currentDir, entry.name)));
      }
    }
  }

  walk(rootDir);
  results.sort();
  return results;
}

export function validateCompilerOptions(
  compilerOptions: Readonly<Record<string, unknown>>,
): string[] {
  const errors: string[] = [];

  for (const flag of REQUIRED_STRICT_FLAGS) {
    if (compilerOptions[flag] !== true) {
      errors.push(
        `compilerOptions.${flag} must be true (got ${JSON.stringify(compilerOptions[flag])})`,
      );
    }
  }

  for (const subflag of STRICT_FAMILY_SUBFLAGS) {
    if (compilerOptions[subflag] === false) {
      errors.push(`compilerOptions.${subflag} must not be set to false`);
    }
  }

  return errors;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resolveTscBinary(rootDir: string): string {
  const binaryName = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
  const localTsc = path.join(rootDir, 'node_modules', '.bin', binaryName);
  if (fs.existsSync(localTsc)) {
    return localTsc;
  }
  return binaryName;
}

export function showResolvedCompilerOptions(
  tsconfigAbsPath: string,
  tscBin: string,
): Record<string, unknown> {
  const result = spawnSync(tscBin, ['--showConfig', '-p', tsconfigAbsPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (result.error !== undefined) {
    throw result.error;
  }

  if (result.status !== 0) {
    const output = [result.stdout, result.stderr]
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .join('\n');
    throw new Error(
      `tsc --showConfig exited with code ${String(result.status)}${output.length > 0 ? `: ${output}` : ''}`,
    );
  }

  const parsed: unknown = JSON.parse(result.stdout);
  if (!isRecord(parsed)) {
    throw new Error(`Unexpected tsc --showConfig output for ${tsconfigAbsPath}`);
  }

  const options = parsed['compilerOptions'];
  if (!isRecord(options)) {
    return {};
  }
  return options;
}

export function checkTsconfigs(
  rootDir: string,
  tscBin: string = resolveTscBinary(rootDir),
): TsconfigCheckResult {
  const files = findTsconfigFiles(rootDir);
  if (files.length === 0) {
    return {
      checked: [],
      failures: [
        {
          file: rootDir,
          errors: ['No tsconfig*.json files found'],
        },
      ],
    };
  }

  const failures: TsconfigFailure[] = [];

  for (const relFile of files) {
    const absFile = path.join(rootDir, relFile);
    try {
      const compilerOptions = showResolvedCompilerOptions(absFile, tscBin);
      const errors = validateCompilerOptions(compilerOptions);
      if (errors.length > 0) {
        failures.push({ file: relFile, errors });
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push({
        file: relFile,
        errors: [`Failed to resolve tsconfig with tsc --showConfig: ${message}`],
      });
    }
  }

  return { checked: files, failures };
}

function runCli(): void {
  const rootDir = process.cwd();
  const result = checkTsconfigs(rootDir);

  if (result.failures.length > 0) {
    for (const failure of result.failures) {
      console.error(`FAIL ${failure.file}`);
      for (const err of failure.errors) {
        console.error(`  - ${err}`);
      }
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `OK: verified D-153 strict flags across ${String(result.checked.length)} tsconfig file(s): ${result.checked.join(', ')}`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
const entryArg = process.argv[1];
if (entryArg !== undefined && path.resolve(entryArg) === currentFile) {
  runCli();
}
