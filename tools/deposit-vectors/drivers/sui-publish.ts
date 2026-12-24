import { TransactionDataBuilder, type Argument, type Command } from '@mysten/sui/transactions';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import type { TransactionCommand } from './sui-anchor.ts';
import { graphql } from './sui-graphql.ts';

function commandThatReturned(argument: Argument): number | undefined {
  if (argument.$kind === 'Result') return argument.Result;
  if (argument.$kind === 'NestedResult') return argument.NestedResult[0];
  return undefined;
}

function toTransactionCommand(command: Command): TransactionCommand {
  if (command.Publish !== undefined) return { kind: 'publish' };
  if (command.MoveCall === undefined) return { kind: 'other' };
  const { package: packageId, module, function: name, arguments: args } = command.MoveCall;
  return {
    kind: 'move-call',
    target: `${normalizeSuiAddress(packageId)}::${module}::${name}`,
    argumentCommands: args.map(commandThatReturned),
  };
}

/** Asks GraphQL because full nodes prune old transactions. */
export async function readTransactionCommands(
  graphqlUrl: string,
  digest: string,
): Promise<readonly TransactionCommand[]> {
  const { transaction } = await graphql<{ transaction: { transactionBcs: string } | null }>(
    graphqlUrl,
    'query($digest: String!) { transaction(digest: $digest) { transactionBcs } }',
    { digest },
  );
  if (transaction === null) throw new Error(`${graphqlUrl} does not have the transaction ${digest}`);
  const bytes = Buffer.from(transaction.transactionBcs, 'base64');
  const answered = TransactionDataBuilder.getDigestFromBytes(bytes);
  if (answered !== digest) {
    throw new Error(`${graphqlUrl} returned the transaction ${answered}, not ${digest}`);
  }
  return TransactionDataBuilder.fromBytes(bytes).commands.map(toTransactionCommand);
}
