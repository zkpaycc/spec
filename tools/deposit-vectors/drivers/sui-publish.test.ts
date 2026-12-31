import { Transaction, type TransactionObjectArgument } from '@mysten/sui/transactions';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveSuiCreatedId } from '../derive.ts';
import { fetchPublishTransaction, readPublishedCode } from './sui-publish.ts';

const OWNER = `0x${'a1'.repeat(32)}`;
const OBJECT_DIGEST = '11111111111111111111111111111112';
const CODE = { modules: ['AA=='], dependencies: [`0x${'1'.padStart(64, '0')}`] };

async function buildPublish(
  handleCap: (tx: Transaction, cap: TransactionObjectArgument) => void,
): Promise<Uint8Array> {
  const tx = new Transaction();
  handleCap(tx, tx.publish(CODE));
  tx.setSender(OWNER);
  tx.setGasPrice(1);
  tx.setGasBudget(1);
  tx.setGasPayment([{ objectId: OWNER, version: '1', digest: OBJECT_DIGEST }]);
  return await tx.build();
}

const makeImmutable = (tx: Transaction, cap: TransactionObjectArgument): void => {
  tx.moveCall({ target: '0x2::package::make_immutable', arguments: [cap] });
};

const createdBy = (transaction: Uint8Array, packageNumber: number, registryNumber: number) => ({
  packageId: deriveSuiCreatedId(transaction, packageNumber),
  registryId: deriveSuiCreatedId(transaction, registryNumber),
});

describe('readPublishedCode', () => {
  it.each([
    ['a coin paid the gas', 0],
    ['an address balance paid the gas', 1],
  ])('returns the code when %s', async (_case, packageNumber) => {
    const publish = await buildPublish(makeImmutable);
    const deployment = createdBy(publish, packageNumber, packageNumber + 1);

    expect(readPublishedCode(publish, deployment)).toMatchObject(CODE);
  });

  it('refuses a Registry that another transaction made', async () => {
    const publish = await buildPublish(makeImmutable);

    expect(() =>
      readPublishedCode(publish, { ...createdBy(publish, 0, 1), registryId: OWNER }),
    ).toThrow(/did not create/);
  });

  it('refuses another object of the publish as the Registry', async () => {
    const publish = await buildPublish(makeImmutable);

    expect(() => readPublishedCode(publish, createdBy(publish, 0, 2))).toThrow(/did not create/);
  });

  it.each<[string, (tx: Transaction, cap: TransactionObjectArgument) => void]>([
    [
      'transfers the cap',
      (tx, cap) => {
        tx.transferObjects([cap], OWNER);
      },
    ],
    [
      'has a command after make_immutable',
      (tx, cap) => {
        makeImmutable(tx, cap);
        tx.publish(CODE);
      },
    ],
    [
      'calls another function',
      (tx, cap) => {
        tx.moveCall({ target: '0x3::package::make_immutable', arguments: [cap] });
      },
    ],
  ])('refuses a publish that %s', async (_case, handleCap) => {
    const publish = await buildPublish(handleCap);

    expect(() => readPublishedCode(publish, createdBy(publish, 0, 1))).toThrow(
      /not proven immutable/,
    );
  });
});

describe('fetchPublishTransaction', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['the package', { object: null }],
    ['its transaction', { object: { previousTransaction: null } }],
  ])('refuses an endpoint that does not have %s', async (_case, data) => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ data })));

    await expect(fetchPublishTransaction('https://graphql.invalid', OWNER)).rejects.toThrow(
      /does not have the transaction/,
    );
  });
});
