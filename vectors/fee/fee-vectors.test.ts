import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_LEG_TAGS,
  ceilFeeExact,
  ceilFeeMultiplyFree,
  generateCeilVectorFile,
  type CeilVectorFile,
  type LegsVectorFile,
  U64_MAX,
  U128_MAX,
  U256_MAX,
  validateCeilVectorFile,
  validateLegsWithSchema,
} from './reference.ts';

const FEE_DIR = path.dirname(fileURLToPath(import.meta.url));
const CEIL_PATH = path.join(FEE_DIR, 'ceil.json');
const LEGS_PATH = path.join(FEE_DIR, 'legs.json');
const LEGS_SCHEMA_PATH = path.join(FEE_DIR, 'legs.schema.json');

describe('fee ceil vectors (ceil.json)', () => {
  it('matches the deterministic generator and validates every row against exact ceil(base * 50 / 10000)', () => {
    const committed = JSON.parse(readFileSync(CEIL_PATH, 'utf8')) as CeilVectorFile;
    expect(validateCeilVectorFile(committed)).toEqual([]);
    expect(committed).toEqual(generateCeilVectorFile(committed.seed));
    expect(committed.rows.length).toBe(14 + 200 * 3);
  });

  it('matches the exact u64, u128, and u256 maximum conformance table rows', () => {
    const committed = JSON.parse(readFileSync(CEIL_PATH, 'utf8')) as CeilVectorFile;
    const byBase = new Map(committed.rows.map((r) => [r.base, r]));

    expect(byBase.get(U64_MAX.toString())).toMatchObject({
      bits: 64,
      fee: '92233720368547759',
      merchant: '18354510353341003856',
    });
    expect(byBase.get(U128_MAX.toString())).toMatchObject({
      bits: 128,
      fee: '1701411834604692317316873037158841058',
      merchant: '338580955086333771146057734394609370397',
    });
    expect(byBase.get(U256_MAX.toString())).toMatchObject({
      bits: 256,
      fee: '578960446186580977117854925043439539266349923328202820197287920039565648200',
      merchant:
        '115213128791129614446453130083644468314003634742312361219260296087873563991735',
    });
  });

  it('proves multiply-free fee equals exact ceil across boundary neighborhoods', () => {
    const probes = [
      0n,
      1n,
      2n,
      199n,
      200n,
      201n,
      399n,
      400n,
      401n,
      U64_MAX - 1n,
      U64_MAX,
      U128_MAX - 1n,
      U128_MAX,
      U256_MAX - 1n,
      U256_MAX,
    ];
    for (const base of probes) {
      expect(ceilFeeMultiplyFree(base)).toBe(ceilFeeExact(base));
    }
  });
});

describe('fee leg conformance scenarios (legs.json and legs.schema.json)', () => {
  it('validates legs.json against legs.schema.json with zero errors', () => {
    const committed = JSON.parse(readFileSync(LEGS_PATH, 'utf8')) as LegsVectorFile;
    const res = validateLegsWithSchema(committed, LEGS_SCHEMA_PATH);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(committed.scenarios.map((s) => s.name)).toEqual([
      'rebasing-shortfall',
      'fee-on-transfer',
      'merchant-refused',
      'fee-refused',
      'two-assets-one-reverting',
      'zero-merchant',
      'base-zero',
    ]);
  });

  it('matches D-139 zero-merchant rule on every allowed tag', () => {
    const committed = JSON.parse(readFileSync(LEGS_PATH, 'utf8')) as LegsVectorFile;
    const zeroMerchant = committed.scenarios.find((s) => s.name === 'zero-merchant');
    expect(zeroMerchant).toBeDefined();
    expect(zeroMerchant?.base).toBe('1');
    expect(zeroMerchant?.applies_to).toEqual([...ALLOWED_LEG_TAGS]);

    for (const tag of ALLOWED_LEG_TAGS) {
      expect(zeroMerchant?.expected[tag]).toEqual({
        merchant_received: '0',
        treasury_received: '0',
        deposit_left: '1',
        event: null,
        fee_to: 'deposit',
      });
    }
  });

  it('rejects a fixture scenario missing one expected outcome for a tag in applies_to', () => {
    const broken = {
      fileVersion: 1,
      fee_bps: 50,
      fee_rounding: 'ceil',
      scenarios: [
        {
          name: 'fee-refused',
          description: 'missing solana.native outcome',
          applies_to: ['eip155.erc20', 'solana.native'],
          base: '1000000',
          expected: {
            'eip155.erc20': {
              merchant_received: '1000000',
              treasury_received: '0',
              deposit_left: '0',
              event: 'Swept',
              fee_to: 'destination',
            },
          },
        },
      ],
    };
    const res = validateLegsWithSchema(broken, LEGS_SCHEMA_PATH);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes('solana.native'))).toBe(true);
  });

  it('rejects a fixture scenario with an extra outcome not listed in applies_to or an unknown tag', () => {
    const extraOutcome = {
      fileVersion: 1,
      fee_bps: 50,
      fee_rounding: 'ceil',
      scenarios: [
        {
          name: 'rebasing-shortfall',
          description: 'has extra outcome for sui.coin',
          applies_to: ['eip155.erc20'],
          base: '1000000',
          expected: {
            'eip155.erc20': {
              merchant_received: '994999',
              treasury_received: '5000',
              deposit_left: '1',
              event: 'Swept',
              fee_to: 'treasury',
            },
            'sui.coin': {
              merchant_received: '994999',
              treasury_received: '5000',
              deposit_left: '1',
              event: 'Swept',
              fee_to: 'treasury',
            },
          },
        },
      ],
    };
    expect(validateLegsWithSchema(extraOutcome, LEGS_SCHEMA_PATH).ok).toBe(false);

    const unknownTag = {
      fileVersion: 1,
      fee_bps: 50,
      fee_rounding: 'ceil',
      scenarios: [
        {
          name: 'base-zero',
          description: 'unknown tag',
          applies_to: ['cardano.ada'],
          base: '0',
          expected: {
            'cardano.ada': {
              merchant_received: '0',
              treasury_received: '0',
              deposit_left: '0',
              event: null,
              fee_to: 'deposit',
            },
          },
        },
      ],
    };
    expect(validateLegsWithSchema(unknownTag, LEGS_SCHEMA_PATH).ok).toBe(false);
  });
});
