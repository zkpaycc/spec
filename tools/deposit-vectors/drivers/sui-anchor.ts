import { bytesToHex } from '../derive.ts';

const MAKE_IMMUTABLE = `0x${'2'.padStart(64, '0')}::package::make_immutable`;
const ADDRESS_BYTES = 32;

export type TransactionCommand =
  | { readonly kind: 'publish' }
  | {
      readonly kind: 'move-call';
      readonly target: string;
      /** The index of the command that returned each argument, if one did. */
      readonly argumentCommands: readonly (number | undefined)[];
    }
  | { readonly kind: 'other' };

/** An UpgradeCap hidden in another object never shows in the effects, so any other transaction proves nothing. */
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

export function decodeRegistryTreasury(contents: Uint8Array): string {
  if (contents.length !== 2 * ADDRESS_BYTES) {
    throw new Error(`Registry holds ${String(contents.length)} bytes, not an id and a treasury`);
  }
  return `0x${bytesToHex(contents.subarray(ADDRESS_BYTES))}`;
}
