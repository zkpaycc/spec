import { describe, expect, it } from 'vitest';
import { syncEvmSweepGas } from './sync-evm-sweep-gas.ts';

describe('sync-evm-sweep-gas (EVM-08)', () => {
  it('is idempotent against committed registry/data EVM networks and assets', () => {
    const result = syncEvmSweepGas({ check: true });
    expect(result.checkedFiles).toBe(19);
    expect(result.updatedFiles).toEqual([]);
  });
});
