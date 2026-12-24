import { bytesToHex } from '../../vectors/deposit/reference/derive.ts';

const MAKE_IMMUTABLE = `0x${'2'.padStart(64, '0')}::package::make_immutable`;
const ADDRESS_BYTES = 32;

export type TransactionCommand =
  | { readonly kind: 'publish' }
  | {
      readonly kind: 'move-call';
      /** `<package>::<module>::<function>` with the full 32-byte package address. */
      readonly target: string;
      /** Per argument, the index of the command that returned it. `undefined` for any other argument. */
      readonly argumentCommands: readonly (number | undefined)[];
    }
  | { readonly kind: 'other' };

/**
 * Only a transaction that is exactly `Publish` and `make_immutable` on the cap it returned proves
 * that nobody can upgrade the package. A cap wrapped in another object never shows in the effects.
 */
export function isImmutablePublish(commands: readonly TransactionCommand[]): boolean {
  const [publish, call] = commands;
  return (
    commands.length === 2 &&
    publish?.kind === 'publish' &&
    call?.kind === 'move-call' &&
    call.target === MAKE_IMMUTABLE &&
    call.argumentCommands[0] === 0
  );
}

/** Reads the BCS bytes of a `deposit::Registry`, which are its object id and then its treasury. */
export function decodeRegistryTreasury(contents: Uint8Array): string {
  if (contents.length !== 2 * ADDRESS_BYTES) {
    throw new Error(`Registry holds ${String(contents.length)} bytes, not an id and a treasury`);
  }
  return `0x${bytesToHex(contents.subarray(ADDRESS_BYTES))}`;
}
