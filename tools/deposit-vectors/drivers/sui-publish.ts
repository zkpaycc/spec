import { isDeepStrictEqual } from 'node:util';
import { Transaction } from '@mysten/sui/transactions';
import { deriveSuiCreatedId, deriveSuiRegistryId, hexToBytes, strip0x } from '../derive.ts';
import { graphql } from './sui-graphql.ts';

export interface SuiDeployment {
  readonly packageId: string;
  readonly rootId: string;
}

export interface SuiPublishedIds extends SuiDeployment {
  readonly registryId: string;
}

export interface PublishedCode {
  readonly modules: string[];
  readonly dependencies: string[];
}

function buildImmutablePublish(code: PublishedCode): Transaction {
  const tx = new Transaction();
  tx.moveCall({ target: '0x2::package::make_immutable', arguments: [tx.publish(code)] });
  return tx;
}

/** Without gas coins an address balance pays. Sui then makes a coin of it before the package. */
export function derivePublishedIds(transaction: Uint8Array): SuiPublishedIds {
  const { payment } = Transaction.from(transaction).getData().gasData;
  const packageIndex = payment?.length === 0 ? 1 : 0;
  const packageId = deriveSuiCreatedId(transaction, packageIndex);
  const rootId = deriveSuiCreatedId(transaction, packageIndex + 1);
  const registryId = deriveSuiRegistryId(hexToBytes(strip0x(rootId)), 0n).address;
  return { packageId, rootId, registryId };
}

/** Throws unless both ids come from this transaction and nobody can change the package. */
export function readPublishedCode(
  transaction: Uint8Array,
  { packageId, rootId }: SuiDeployment,
): PublishedCode {
  const published = derivePublishedIds(transaction);
  if (published.packageId !== packageId || published.rootId !== rootId) {
    throw new Error(`The transaction did not create package ${packageId} and root ${rootId}`);
  }
  const { inputs, commands } = Transaction.from(transaction).getData();
  const code = commands[0]?.Publish;
  if (
    inputs.length > 0 ||
    code === undefined ||
    !isDeepStrictEqual(commands, buildImmutablePublish(code).getData().commands)
  ) {
    throw new Error(`Package ${packageId} is not proven immutable by its publish`);
  }
  return code;
}

/** Asks GraphQL because full nodes prune old transactions. */
export async function fetchPublishTransaction(
  graphqlUrl: string,
  packageId: string,
): Promise<Uint8Array> {
  const { object } = await graphql<{
    object: { previousTransaction: { transactionBcs: string } | null } | null;
  }>(
    graphqlUrl,
    'query($id: SuiAddress!) { object(address: $id) { previousTransaction { transactionBcs } } }',
    { id: packageId },
  );
  if (!object?.previousTransaction) {
    throw new Error(`${graphqlUrl} does not have the transaction that published ${packageId}`);
  }
  return Buffer.from(object.previousTransaction.transactionBcs, 'base64');
}
