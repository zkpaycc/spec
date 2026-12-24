import { Transaction, TransactionDataBuilder } from '@mysten/sui/transactions';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isImmutablePublish } from './sui-anchor.ts';
import { readTransactionCommands } from './sui-publish.ts';

const GRAPHQL_URL = 'https://graphql.invalid';
const OWNER = `0x${'a1'.repeat(32)}`;
const OBJECT_DIGEST = '11111111111111111111111111111112';

async function buildPublish(handleCap: 'make-immutable' | 'transfer'): Promise<Uint8Array> {
  const tx = new Transaction();
  const cap = tx.publish({ modules: ['AA=='], dependencies: [] });
  if (handleCap === 'transfer') tx.transferObjects([cap], OWNER);
  else tx.moveCall({ target: '0x2::package::make_immutable', arguments: [cap] });
  tx.setSender(OWNER);
  tx.setGasPrice(1);
  tx.setGasBudget(1);
  tx.setGasPayment([{ objectId: OWNER, version: '1', digest: OBJECT_DIGEST }]);
  return await tx.build();
}

describe('readTransactionCommands', () => {
  let immutablePublish: Uint8Array;
  let digest: string;
  let served: Uint8Array | null;

  beforeEach(async () => {
    immutablePublish = await buildPublish('make-immutable');
    digest = TransactionDataBuilder.getDigestFromBytes(immutablePublish);
    served = immutablePublish;
    vi.stubGlobal('fetch', (_url: string, init: { body: string }) => {
      const { variables } = JSON.parse(init.body) as { variables: { digest: string } };
      const transaction =
        served === null || variables.digest !== digest
          ? null
          : { transactionBcs: Buffer.from(served).toString('base64') };
      return Promise.resolve(Response.json({ data: { transaction } }));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads the commands that prove an immutable publish', async () => {
    const commands = await readTransactionCommands(GRAPHQL_URL, digest);

    expect(isImmutablePublish(commands)).toBe(true);
  });

  it('reads the commands of a publish that kept the cap', async () => {
    served = await buildPublish('transfer');
    digest = TransactionDataBuilder.getDigestFromBytes(served);

    const commands = await readTransactionCommands(GRAPHQL_URL, digest);

    expect(commands).toEqual([{ kind: 'publish' }, { kind: 'other' }]);
  });

  it('refuses the bytes of another transaction', async () => {
    served = await buildPublish('transfer');

    await expect(readTransactionCommands(GRAPHQL_URL, digest)).rejects.toThrow(/returned the/);
  });

  it('refuses a transaction the endpoint does not have', async () => {
    served = null;

    await expect(readTransactionCommands(GRAPHQL_URL, digest)).rejects.toThrow(/does not have/);
  });
});
