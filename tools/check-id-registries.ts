import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

export interface CsvRow {
  readonly line: number;
  readonly key: string;
  readonly cells: Readonly<Record<string, string>>;
}

export interface ParsedCsv {
  readonly rows: readonly CsvRow[];
  readonly errors: readonly string[];
}

export interface CsvRegistry {
  readonly file: string;
  readonly columns: readonly [string, string, string, string];
  readonly keyPattern: RegExp;
  readonly checkRow: (key: number, cells: Readonly<Record<string, string>>) => string[];
  readonly mayChange: (column: string, baseValue: string) => boolean;
}

const FAMILY_STATUSES = ['launch', 'later', 'experimental', 'reserved', 'escape'];
const TERM_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  core: [0x01, 0x03],
  optional: [0x04, 0x7f],
  'must-understand': [0x80, 0xff],
};
const MAX_FIELD_BYTES = 65535;

function isSizedEncoding(value: string, kinds: readonly string[]): boolean {
  const match = /^([a-z]+):([1-9][0-9]*)(?:-([1-9][0-9]*))?$/.exec(value);
  if (match === null) return false;
  const [, kind = '', low, high] = match;
  if (!kinds.includes(kind) || (kind === 'bytes') !== (high === undefined)) return false;
  const max = Number(high ?? low);
  return Number(low) <= max && max <= MAX_FIELD_BYTES;
}

function checkFixedRow(cells: Readonly<Record<string, string>>, expected: string): string[] {
  const actual = Object.values(cells).join(',');
  return actual === expected ? [] : [`must be "${expected}", got "${actual}"`];
}

function checkFamilyRow(code: number, cells: Readonly<Record<string, string>>): string[] {
  if (code === 0x00) return checkFixedRow(cells, '0x00,-,reserved,none');
  if (code === 0xff) return checkFixedRow(cells, '0xff,escape,escape,none');

  const { name = '', status = '', network_ref: networkRef = '' } = cells;
  const errors: string[] = [];
  if (!/^[a-z][a-z0-9-]*$/.test(name)) errors.push(`invalid family name "${name}"`);
  if (!FAMILY_STATUSES.includes(status) || status === 'escape') {
    errors.push(`invalid status "${status}"`);
  }
  if (
    !['int32', 'draft', 'none'].includes(networkRef) &&
    !isSizedEncoding(networkRef, ['uint', 'ascii', 'bytes'])
  ) {
    errors.push(`invalid network_ref "${networkRef}"`);
  }
  if (status === 'reserved' && networkRef !== 'none') {
    errors.push('a reserved family must have network_ref "none"');
  }
  if (status === 'launch' && ['draft', 'none'].includes(networkRef)) {
    errors.push('a launch family must declare a concrete network_ref');
  }
  return errors;
}

function checkTermRow(tag: number, cells: Readonly<Record<string, string>>): string[] {
  if (tag === 0x00) return checkFixedRow(cells, '0x00,-,reserved,none');

  const { name = '', range = '', value = '' } = cells;
  const errors: string[] = [];
  if (!/^[a-z][a-z0-9_]*$/.test(name)) errors.push(`invalid term name "${name}"`);
  if (!['family', 'bytes', 'utf8'].includes(value) && !isSizedEncoding(value, ['uint'])) {
    errors.push(`invalid value "${value}"`);
  }
  const bounds = Object.hasOwn(TERM_RANGES, range) ? TERM_RANGES[range] : undefined;
  if (bounds === undefined) {
    errors.push(`invalid range "${range}"`);
  } else if (tag < bounds[0] || tag > bounds[1]) {
    errors.push(`tag is outside range "${range}"`);
  }
  return errors;
}

export const FAMILIES: CsvRegistry = {
  file: 'id/families.csv',
  columns: ['code', 'name', 'status', 'network_ref'],
  keyPattern: /^0x(?:[0-9a-f]{2}|(?!00)[0-9a-f]{4})$/,
  checkRow: checkFamilyRow,
  mayChange: (column, baseValue) =>
    column === 'status' ||
    (column === 'network_ref' && (baseValue === 'draft' || baseValue === 'none')),
};

export const TERMS: CsvRegistry = {
  file: 'id/terms.csv',
  columns: ['tag', 'name', 'range', 'value'],
  keyPattern: /^0x[0-9a-f]{2}$/,
  checkRow: checkTermRow,
  mayChange: () => false,
};

export function parseCsv(registry: CsvRegistry, raw: string): ParsedCsv {
  const { file, columns, keyPattern, checkRow } = registry;
  if (raw.includes('\r') || !raw.endsWith('\n')) {
    return { rows: [], errors: [`${file}: lines must end with LF, the last one included`] };
  }
  const [header, ...lines] = raw.slice(0, -1).split('\n');
  if (header !== columns.join(',')) {
    return { rows: [], errors: [`${file}:1: header must be "${columns.join(',')}"`] };
  }

  const rows: CsvRow[] = [];
  const errors: string[] = [];
  let previousKey = -1;
  for (const [index, text] of lines.entries()) {
    const line = index + 2;
    const values = text.split(',');
    const [key = ''] = values;
    if (values.length !== columns.length || values.some((value) => !/^[^"\s]+$/.test(value))) {
      errors.push(`${file}:${String(line)}: needs ${String(columns.length)} plain cells`);
      continue;
    }
    if (!keyPattern.test(key)) {
      errors.push(`${file}:${String(line)}: invalid ${columns[0]} "${key}"`);
      continue;
    }
    const numericKey = Number(key);
    if (numericKey <= previousKey) {
      errors.push(`${file}:${String(line)}: "${key}" is duplicated or out of ascending order`);
    }
    previousKey = numericKey;
    const cells = Object.fromEntries(columns.map((column, i) => [column, values[i] ?? '']));
    errors.push(
      ...checkRow(numericKey, cells).map((message) => `${file}:${String(line)}: ${message}`),
    );
    rows.push({ line, key, cells });
  }
  return { rows, errors };
}

export function checkAppendOnly(
  registry: CsvRegistry,
  baseRows: readonly CsvRow[],
  headRows: readonly CsvRow[],
): string[] {
  const { file, columns, mayChange } = registry;
  const headByKey = new Map(headRows.map((row) => [row.key, row]));
  const errors: string[] = [];
  for (const base of baseRows) {
    const head = headByKey.get(base.key);
    if (head === undefined) {
      errors.push(`${file}: published row "${base.key}" was removed`);
      continue;
    }
    for (const column of columns) {
      const before = base.cells[column] ?? '';
      const after = head.cells[column] ?? '';
      if (before !== after && !mayChange(column, before)) {
        errors.push(
          `${file}:${String(head.line)}: ${column} of "${base.key}" changed from "${before}" to "${after}"`,
        );
      }
    }
  }
  return errors;
}

function readAtCommit(repoRoot: string, commit: string, file: string): string | null {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  const exists = git('ls-tree', '--name-only', commit, '--', file).trim().length > 0;
  return exists ? git('show', `${commit}:${file}`) : null;
}

export function checkIdRegistries(repoRoot: string, baseRef?: string): string[] {
  return [FAMILIES, TERMS].flatMap((registry) => {
    const head = parseCsv(registry, readFileSync(path.join(repoRoot, registry.file), 'utf8'));
    if (head.errors.length > 0 || baseRef === undefined) return [...head.errors];
    const baseRaw = readAtCommit(repoRoot, baseRef, registry.file);
    if (baseRaw === null) return [];
    const base = parseCsv(registry, baseRaw);
    return base.errors.length > 0
      ? base.errors.map((error) => `${baseRef}: ${error}`)
      : checkAppendOnly(registry, base.rows, head.rows);
  });
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { 'base-ref': { type: 'string' } } });
  const errors = checkIdRegistries(path.resolve(import.meta.dirname, '..'), values['base-ref']);
  for (const error of errors) console.error(`FAIL ${error}`);
  if (errors.length > 0) process.exitCode = 1;
  else console.log('id:validate OK');
}
