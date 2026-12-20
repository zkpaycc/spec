import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js';

export const FEE_BPS = 50n;
export const FEE_DENOMINATOR = 10_000n;
export const FEE_DIVISOR = 200n;
export const DEFAULT_CEIL_SEED = 'zkpay-con-02-fee-ceil-v1';
export const RANDOM_ROWS_PER_WIDTH = 200;

export type BitWidth = 64 | 128 | 256;

export const ALLOWED_LEG_TAGS = [
  'eip155.native',
  'eip155.erc20',
  'tron.native',
  'tron.trc10',
  'tron.trc20',
  'solana.native',
  'solana.token',
  'tvm.native',
  'tvm.jetton',
  'sui.coin',
  'near.native',
  'near.nep141',
] as const;

export type LegTag = (typeof ALLOWED_LEG_TAGS)[number];
export type FeeRecipient = 'treasury' | 'destination' | 'deposit';

export interface CeilVectorRow {
  readonly base: string;
  readonly fee: string;
  readonly merchant: string;
  readonly bits: BitWidth;
  readonly kind: 'conformance' | 'random';
  readonly note?: string;
}

export interface CeilVectorFile {
  readonly fileVersion: 1;
  readonly fee_bps: 50;
  readonly fee_rounding: 'ceil';
  readonly seed: string;
  readonly rows: readonly CeilVectorRow[];
}

export interface LegOutcome {
  readonly merchant_received: string;
  readonly treasury_received: string;
  readonly deposit_left: string;
  readonly event: string | null;
  readonly fee_to: FeeRecipient;
  readonly note?: string;
}

export interface LegScenario {
  readonly name: string;
  readonly description: string;
  readonly applies_to: readonly LegTag[];
  readonly base: string;
  readonly expected: Readonly<Partial<Record<LegTag, LegOutcome>>>;
}

export interface LegsVectorFile {
  readonly fileVersion: 1;
  readonly fee_bps: 50;
  readonly fee_rounding: 'ceil';
  readonly scenarios: readonly LegScenario[];
}

export const U64_MAX = (1n << 64n) - 1n;
export const U128_MAX = (1n << 128n) - 1n;
export const U256_MAX = (1n << 256n) - 1n;

const WIDTH_MAX: Readonly<Record<BitWidth, bigint>> = {
  64: U64_MAX,
  128: U128_MAX,
  256: U256_MAX,
};

const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;

export const CONFORMANCE_BASES: readonly {
  readonly base: bigint;
  readonly bits: BitWidth;
  readonly note: string;
}[] = [
  { base: 0n, bits: 64, note: 'empty leg, nothing moves' },
  { base: 1n, bits: 64, note: 'merchant amount is 0 (D-139 zero-merchant rule)' },
  { base: 2n, bits: 64, note: 'smallest leg that pays the merchant' },
  { base: 199n, bits: 64, note: 'ceil, not floor' },
  { base: 200n, bits: 64, note: 'exact multiple' },
  { base: 201n, bits: 64, note: 'one over a multiple' },
  { base: 399n, bits: 64, note: 'one below second multiple' },
  { base: 400n, bits: 64, note: 'second exact multiple' },
  { base: 401n, bits: 64, note: 'one over second multiple' },
  { base: 1_000_000n, bits: 64, note: '1 USDC or USDT at 6 decimals' },
  { base: 1_234_567n, bits: 64, note: 'non-round' },
  { base: U64_MAX, bits: 64, note: 'u64 max (Solana, Sui)' },
  { base: U128_MAX, bits: 128, note: 'u128 max (NEAR)' },
  { base: U256_MAX, bits: 256, note: 'u256 max (EVM, TRON)' },
];

/**
 * Overflow-safe multiply-free ceil(base * 50 / 10000) == ceil(base / 200).
 */
export function ceilFeeMultiplyFree(base: bigint): bigint {
  if (base < 0n) {
    throw new RangeError(`base must be non-negative, got ${base.toString()}`);
  }
  return base / FEE_DIVISOR + (base % FEE_DIVISOR === 0n ? 0n : 1n);
}

/**
 * Arbitrary-precision reference formula ceil(base * 50 / 10000).
 */
export function ceilFeeExact(base: bigint): bigint {
  if (base < 0n) {
    throw new RangeError(`base must be non-negative, got ${base.toString()}`);
  }
  if (base === 0n) {
    return 0n;
  }
  return (base * FEE_BPS + (FEE_DENOMINATOR - 1n)) / FEE_DENOMINATOR;
}

export function splitFee(base: bigint): { readonly fee: bigint; readonly merchant: bigint } {
  const fee = ceilFeeMultiplyFree(base);
  const exact = ceilFeeExact(base);
  if (fee !== exact) {
    throw new Error(
      `fee mismatch for base=${base.toString()}: multiplyFree=${fee.toString()} exact=${exact.toString()}`,
    );
  }
  return { fee, merchant: base - fee };
}

function deterministicBigInt(seed: string, width: BitWidth, index: number): bigint {
  const byteCount = width / 8;
  const digest = createHash('sha256')
    .update(`${seed}:bits=${String(width)}:idx=${String(index)}`)
    .digest();
  let val = 0n;
  for (let i = 0; i < byteCount; i += 1) {
    const byte = digest[i];
    if (byte === undefined) {
      throw new Error('sha256 digest shorter than expected');
    }
    val = (val << 8n) | BigInt(byte);
  }
  // Ensure 128-bit random rows sit strictly above u64::MAX and 256-bit rows above u128::MAX.
  if (width === 128 && val <= U64_MAX) {
    val |= 1n << 64n;
  } else if (width === 256 && val <= U128_MAX) {
    val |= 1n << 128n;
  }
  return val;
}

export function generateCeilVectorFile(seed: string = DEFAULT_CEIL_SEED): CeilVectorFile {
  const rows: CeilVectorRow[] = [];

  for (const item of CONFORMANCE_BASES) {
    const { fee, merchant } = splitFee(item.base);
    rows.push({
      base: item.base.toString(),
      fee: fee.toString(),
      merchant: merchant.toString(),
      bits: item.bits,
      kind: 'conformance',
      note: item.note,
    });
  }

  const widths: readonly BitWidth[] = [64, 128, 256];
  for (const width of widths) {
    for (let i = 0; i < RANDOM_ROWS_PER_WIDTH; i += 1) {
      const base = deterministicBigInt(seed, width, i);
      const { fee, merchant } = splitFee(base);
      rows.push({
        base: base.toString(),
        fee: fee.toString(),
        merchant: merchant.toString(),
        bits: width,
        kind: 'random',
      });
    }
  }

  return {
    fileVersion: 1,
    fee_bps: 50,
    fee_rounding: 'ceil',
    seed,
    rows,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBitWidth(value: unknown): value is BitWidth {
  return value === 64 || value === 128 || value === 256;
}

export function validateCeilVectorFile(data: unknown): string[] {
  const errors: string[] = [];

  if (!isRecord(data)) {
    return ['ceil.json root must be a JSON object'];
  }
  if (data['fileVersion'] !== 1) {
    errors.push(`unexpected fileVersion: ${String(data['fileVersion'])}`);
  }
  if (data['fee_bps'] !== 50 || data['fee_rounding'] !== 'ceil') {
    errors.push(
      `unexpected fee parameters: bps=${String(data['fee_bps'])} rounding=${String(data['fee_rounding'])}`,
    );
  }
  if (!Array.isArray(data['rows'])) {
    errors.push('ceil.json must contain a rows array');
    return errors;
  }

  const randomCounts: Record<BitWidth, number> = { 64: 0, 128: 0, 256: 0 };
  const seenConformanceBases = new Set<string>();
  const rows: readonly unknown[] = data['rows'];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const label = `rows[${String(i)}]`;
    if (!isRecord(row)) {
      errors.push(`${label}: row must be an object`);
      continue;
    }
    const bitsVal = row['bits'];
    if (!isBitWidth(bitsVal)) {
      errors.push(`${label}: invalid bits ${String(bitsVal)}`);
      continue;
    }
    const baseStr = row['base'];
    const feeStr = row['fee'];
    const merchantStr = row['merchant'];
    if (
      typeof baseStr !== 'string' ||
      typeof feeStr !== 'string' ||
      typeof merchantStr !== 'string' ||
      !DECIMAL_RE.test(baseStr) ||
      !DECIMAL_RE.test(feeStr) ||
      !DECIMAL_RE.test(merchantStr)
    ) {
      errors.push(`${label}: base/fee/merchant must be canonical unsigned decimal strings`);
      continue;
    }
    const base = BigInt(baseStr);
    const fee = BigInt(feeStr);
    const merchant = BigInt(merchantStr);
    const maxVal = WIDTH_MAX[bitsVal];
    if (base > maxVal) {
      errors.push(`${label}: base exceeds ${String(bitsVal)}-bit maximum`);
    }
    const multiplyFree = ceilFeeMultiplyFree(base);
    const exact = ceilFeeExact(base);
    if (multiplyFree !== exact) {
      errors.push(`${label}: multiply-free fee ${multiplyFree.toString()} != exact ${exact.toString()}`);
    }
    if (fee !== multiplyFree) {
      errors.push(`${label}: fee ${fee.toString()} != expected ${multiplyFree.toString()}`);
    }
    if (merchant !== base - fee) {
      errors.push(`${label}: merchant ${merchant.toString()} != base - fee (${(base - fee).toString()})`);
    }
    const kind = row['kind'];
    if (kind === 'conformance') {
      seenConformanceBases.add(baseStr);
    } else if (kind === 'random') {
      randomCounts[bitsVal] += 1;
    } else {
      errors.push(`${label}: invalid kind ${String(kind)}`);
    }
  }

  for (const required of CONFORMANCE_BASES) {
    if (!seenConformanceBases.has(required.base.toString())) {
      errors.push(`missing required conformance base ${required.base.toString()}`);
    }
  }

  for (const width of [64, 128, 256] as const) {
    if (randomCounts[width] !== RANDOM_ROWS_PER_WIDTH) {
      errors.push(
        `expected ${String(RANDOM_ROWS_PER_WIDTH)} random rows for bits=${String(width)}, got ${String(randomCounts[width])}`,
      );
    }
  }

  return errors;
}

export function validateLegsWithSchema(
  data: unknown,
  schemaPath: string,
): { readonly ok: boolean; readonly errors: readonly string[] } {
  const schemaRaw = JSON.parse(readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  const validate = ajv.compile(schemaRaw);
  const valid = validate(data);

  const errors: string[] = [];
  if (!valid) {
    const ajvErrors: readonly ErrorObject[] = validate.errors ?? [];
    for (const err of ajvErrors) {
      errors.push(`${err.instancePath || '/'}: ${err.message ?? 'schema violation'}`);
    }
    return { ok: false, errors };
  }

  const parsed = data as LegsVectorFile;
  for (const scenario of parsed.scenarios) {
    const appliesSet = new Set<string>(scenario.applies_to);
    const expectedKeys = Object.keys(scenario.expected);
    for (const tag of appliesSet) {
      if (!Object.prototype.hasOwnProperty.call(scenario.expected, tag)) {
        errors.push(`scenario "${scenario.name}": missing expected outcome for tag "${tag}"`);
      }
    }
    for (const key of expectedKeys) {
      if (!appliesSet.has(key)) {
        errors.push(`scenario "${scenario.name}": unexpected outcome key "${key}" not in applies_to`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function defaultFeeDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const dir = defaultFeeDir();
  const ceilPath = path.join(dir, 'ceil.json');
  const legsPath = path.join(dir, 'legs.json');
  const schemaPath = path.join(dir, 'legs.schema.json');

  if (process.argv.includes('--write')) {
    const generated = generateCeilVectorFile();
    writeFileSync(ceilPath, `${JSON.stringify(generated, null, 2)}\n`, 'utf8');
    console.log(`wrote ${String(generated.rows.length)} rows to ${ceilPath}`);
  }

  const ceilData = JSON.parse(readFileSync(ceilPath, 'utf8')) as CeilVectorFile;
  const ceilErrors = validateCeilVectorFile(ceilData);

  const legsData = JSON.parse(readFileSync(legsPath, 'utf8')) as unknown;
  const legsResult = validateLegsWithSchema(legsData, schemaPath);

  const allErrors = [...ceilErrors, ...legsResult.errors];
  if (allErrors.length > 0) {
    for (const err of allErrors) {
      console.error(`fee-vectors error: ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `fee-vectors OK: ${String(ceilData.rows.length)} ceil rows verified and legs.json matches legs.schema.json`,
  );
}
