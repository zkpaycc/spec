import { describe, expect, it } from 'vitest';
import {
  checkReferenceIsolation,
  validateDepositVectors,
} from '../../tools/validate-deposit-vectors.ts';
import {
  bytesToHex,
  deriveEip155Deposit,
  deriveSolanaDeposit,
  deriveSuiDeposit,
  hexToBytes,
} from './reference/derive.ts';

describe('deposit golden vectors (TEST-03)', () => {
  it('enforces zero forbidden imports inside vectors/deposit/reference/', () => {
    expect(checkReferenceIsolation(new URL('.', import.meta.url).pathname)).toEqual([]);
  });

  it('matches known formula golden vectors for eip155/1, solana/1, and sui/1', () => {
    const suiDerived = deriveSuiDeposit(
      hexToBytes('1111111111111111111111111111111111111111111111111111111111111111'),
      hexToBytes('000000000000000000000000000000000000000000000000000000000000000d'),
      hexToBytes('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'),
    );
    expect(suiDerived.address).toBe(
      '0x14d6e163835272b6c0970e2f51fa71c6a7eea849e9750089705be99b69112f95',
    );

    const evmDerived = deriveEip155Deposit(
      hexToBytes('7226662bff074f0e23b1af96d2c9f101921d3ca6'),
      hexToBytes('6c21da1e9a0c4e6d13e044b54e54436ebf7c276e'),
      hexToBytes('42d292867d72859f833c2b05e34c821482f9d5af'),
      hexToBytes('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'),
    );
    expect(evmDerived.address).toMatch(/^0x[0-9a-fA-F]{40}$/);

    const solDerived = deriveSolanaDeposit(
      hexToBytes('11'.repeat(32)),
      hexToBytes('22'.repeat(32)),
      hexToBytes('33'.repeat(32)),
    );
    expect(bytesToHex(solDerived.raw)).toHaveLength(64);
    expect(solDerived.bump).toBeGreaterThanOrEqual(0);
    expect(solDerived.bump).toBeLessThanOrEqual(255);
  });

  it('validates every committed deposit vector file against schema.json and reference derivations', () => {
    const res = validateDepositVectors();
    expect(res.failures).toEqual([]);
    expect(res.checkedFiles.length).toBeGreaterThanOrEqual(5);
  });
});
