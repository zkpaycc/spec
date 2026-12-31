import { isDeepStrictEqual } from 'node:util';
import { Transaction } from '@mysten/sui/transactions';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import { deriveSuiCreatedId } from '../derive.ts';
import { graphql } from './sui-graphql.ts';

const MAKE_IMMUTABLE = {
  $kind: 'MoveCall',
  MoveCall: {
    package: normalizeSuiAddress('0x2'),
    module: 'package',
    function: 'make_immutable',
    typeArguments: [],
    arguments: [{ $kind: 'Result', Result: 0 }],
  },
};

export interface SuiDeployment {
  readonly packageId: string;
  readonly registryId: string;
}

export interface PublishedCode {
  readonly modules: readonly string[];
  readonly dependencies: readonly string[];
}

/** Without gas coins an address balance pays. Sui then makes a coin of it before the package. */
export function derivePublishedIds(transaction: Uint8Array): SuiDeployment {
  const { payment } = Transaction.from(transaction).getData().gasData;
  const packageNumber = payment?.length === 0 ? 1 : 0;
  return {
    packageId: deriveSuiCreatedId(transaction, packageNumber),
    registryId: deriveSuiCreatedId(transaction, packageNumber + 1),
  };
}

/** Throws unless both ids come from this transaction and nobody can change the package. */
export function readPublishedCode(
  transaction: Uint8Array,
  { packageId, registryId }: SuiDeployment,
): PublishedCode {
  const published = derivePublishedIds(transaction);
  if (published.packageId !== packageId || published.registryId !== registryId) {
    throw new Error(`The transaction did not create package ${packageId} and ${registryId}`);
  }
  const { inputs, commands } = Transaction.from(transaction).getData();
  const [publish, ...others] = commands;
  if (
    inputs.length > 0 ||
    publish?.Publish === undefined ||
    !isDeepStrictEqual(others, [MAKE_IMMUTABLE])
  ) {
    throw new Error(`Package ${packageId} is not proven immutable by its publish`);
  }
  return publish.Publish;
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
