const MAKE_IMMUTABLE = `0x${'2'.padStart(64, '0')}::package::make_immutable`;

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
