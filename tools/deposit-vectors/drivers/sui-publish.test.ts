import { Transaction, type TransactionObjectArgument } from '@mysten/sui/transactions';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveSuiCreatedId, deriveSuiRegistryId, hexToBytes, strip0x } from '../derive.ts';
import { fetchPublishTransaction, readPublishedCode } from './sui-publish.ts';

const OWNER = `0x${'a1'.repeat(32)}`;
const GAS_COIN = { objectId: OWNER, version: '1', digest: '11111111111111111111111111111112' };
const CODE = { modules: ['AA=='], dependencies: [`0x${'1'.padStart(64, '0')}`] };

async function buildPublish(
  handleCap: (tx: Transaction, cap: TransactionObjectArgument) => void,
  gasCoins = [GAS_COIN],
): Promise<Uint8Array> {
  const tx = new Transaction();
  handleCap(tx, tx.publish(CODE));
  tx.setSender(OWNER);
  tx.setGasPrice(1);
  tx.setGasBudget(1);
  tx.setExpiration({ Epoch: 1 });
  tx.setGasPayment(gasCoins);
  return await tx.build();
}

const makeImmutable = (tx: Transaction, cap: TransactionObjectArgument): void => {
  tx.moveCall({ target: '0x2::package::make_immutable', arguments: [cap] });
};

const createdBy = (transaction: Uint8Array, packageIndex = 0) => ({
  packageId: deriveSuiCreatedId(transaction, packageIndex),
  rootId: deriveSuiCreatedId(transaction, packageIndex + 1),
});

describe('readPublishedCode', () => {
  it.each([
    ['a coin paid the gas', [GAS_COIN], 0],
    ['an address balance paid the gas', [], 1],
  ])('returns the code when %s', async (_case, gasCoins, packageIndex) => {
    const publish = await buildPublish(makeImmutable, gasCoins);

    expect(readPublishedCode(publish, createdBy(publish, packageIndex))).toMatchObject(CODE);
  });

  it.each(['packageId', 'rootId'])('refuses a %s of another transaction', async (name) => {
    const publish = await buildPublish(makeImmutable);

    expect(() => readPublishedCode(publish, { ...createdBy(publish), [name]: OWNER })).toThrow(
      /did not create/,
    );
  });

  it('derives Registry #0 deterministically from rootId', async () => {
    const publish = await buildPublish(makeImmutable);
    const ids = createdBy(publish);
    expect(deriveSuiRegistryId(hexToBytes(strip0x(ids.rootId)), 0n).address).toMatch(
      /^0x[0-9a-f]{64}$/,
    );
  });

  it.each([
    ['Root as the package and the FeeCollectorCap as the Root', [GAS_COIN], 1],
    ['gas coin as the package and the package as the Root', [], 0],
  ])('refuses the %s', async (_case, gasCoins, packageIndex) => {
    const publish = await buildPublish(makeImmutable, gasCoins);

    expect(() => readPublishedCode(publish, createdBy(publish, packageIndex))).toThrow(
      /did not create/,
    );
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
      'has an input',
      (tx, cap) => {
        makeImmutable(tx, cap);
        tx.pure.bool(true);
      },
    ],
    [
      'calls make_immutable of another package',
      (tx, cap) => {
        tx.moveCall({ target: '0x3::package::make_immutable', arguments: [cap] });
      },
    ],
    [
      'shares the cap',
      (tx, cap) => {
        tx.moveCall({
          target: '0x2::transfer::public_share_object',
          typeArguments: ['0x2::package::UpgradeCap'],
          arguments: [cap],
        });
      },
    ],
  ])('refuses a publish that %s', async (_case, handleCap) => {
    const publish = await buildPublish(handleCap);

    expect(() => readPublishedCode(publish, createdBy(publish))).toThrow(/not proven immutable/);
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
