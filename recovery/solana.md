# Recovery on Solana (`solana/1`)

How to check a `solana/1` payment id and sweep its SOL, SPL tokens and Token-2022 tokens without zkpay. The manual checks use the `solana` and `spl-token` command line tools.

## Step 1: Decode the payment id

Run this in a checkout of this repo:

```sh
node recovery/decode.mjs "<zkpay1...>" --json
```

These fields are 32 bytes each, in hex: `networkRef` is the genesis hash, `anchor` the program id, `destination` the merchant's address, and `digest` a seed of the deposit address. A token shows up in `terms` under tag 1: `0x00` and the mint for an SPL token, `0x01` and the mint for a Token-2022 token.

`npx zkpay-recover@latest show "<zkpay1...>" --json` shows the same.

## Step 2: Run the anchor check

All four must hold. If one does not, stop: don't sweep, and don't send money to the id.

1. `getGenesisHash` equals `networkRef`.
2. The program account is executable and `BPFLoaderUpgradeab1e11111111111111111111111` owns it. Bytes 4 to 35 of its data are the address of its `ProgramData` account.
3. Byte 12 of the `ProgramData` account is `0x00`, which means that the program has no upgrade authority and nobody can change it. `0x01` means that somebody still can.
4. The SHA-256 of the `ProgramData` account from byte 45 on, without the zero bytes at its end, equals `program_hash` in [`schemes/solana-1.json`](../schemes/solana-1.json).

This shows the third one, where the line must read `Authority: none`:

```sh
solana program show "$PROGRAM_ID" --url "$SOLANA_RPC_URL"
```

## Step 3: Derive the deposit address and read its balances

The deposit address is the canonical PDA `find_program_address(["zkpay", destination, digest], program_id)`. SOL sits there. Tokens sit in its associated token account, `ATA(deposit, token_program, mint)`.

With `zkpay-recover`:

```sh
npx zkpay-recover@latest address "<zkpay1...>" --rpc "$SOLANA_RPC_URL"
npx zkpay-recover@latest balances "<zkpay1...>" --rpc "$SOLANA_RPC_URL"
```

With the Solana tools, once you know the address:

```sh
solana balance "$DEPOSIT_PDA" --url "$SOLANA_RPC_URL"
spl-token balance "$MINT" --owner "$DEPOSIT_PDA" --url "$SOLANA_RPC_URL"
```

## Step 4: Attached code

Nothing to do on Solana. The program is already on chain at `$PROGRAM_ID`.

## Step 5: Send the sweep

### In a browser

Open `https://pay.zkpay.cc/x/<zkpay1...>` or [your own build of it](README.md#ways-to-sweep-easiest-first). Wait until the contract check passes, connect a Solana wallet and click "Forward".

### With `zkpay-recover`

```sh
npx zkpay-recover@latest sweep "<zkpay1...>" --rpc "$SOLANA_RPC_URL" --key file:/path/to/fee-payer.json
```

This sweeps the deposit's associated token accounts. To sweep another token account that belongs to the deposit, add `--token-account <address>`. The mint is the one passed with `--asset`, or else the one in the payment id.

### With your own transaction

The program has one instruction for SOL and one for tokens. In the account lists, `W` is writable, `R` is read-only and `S` signs.

| Instruction | Data | Accounts, in this order |
| --- | --- | --- |
| `sweep_native` | `0x00`, then the 32-byte digest | `deposit` (W), `destination` (W), `treasury` (W), System Program (R) |
| `sweep_token` | `0x01`, then the 32-byte digest | `deposit` (R), `depositTokenAccount` (W), `mint` (R), `destination` (R), `destinationAta` (W), `treasuryAta` (W), `tokenProgram` (R), then up to 20 accounts for the transfer hook of a Token-2022 mint |

`treasury` is in `schemes/solana-1.json`. `depositTokenAccount` is any token account of the mint that the deposit owns, normally its associated token account.

`sweep_token` fails while the merchant has no associated token account for the mint. So put the Associated Token Program's `CreateIdempotent` in front of it, in the same transaction. It opens the account at your cost, or does nothing if there is one:

| Instruction | Data | Accounts, in this order |
| --- | --- | --- |
| `CreateIdempotent` | `0x01` | `payer` (W, S), `destinationAta` (W), `destination` (R), `mint` (R), System Program (R), `tokenProgram` (R) |

### Check the result

Look for a line in the transaction log that starts with one of these:

- `Program data: emtwYXkuc3dlcHQ=` is `zkpay.swept` in base64. The merchant got `base - ceil(base * 50 / 10000)` of a balance of `base`, or all of it if the treasury could not receive the fee.
- `Program data: emtwYXkuZGVmZXJyZWQ=` is `zkpay.deferred`. Nothing moved, because the merchant's account would hold less SOL than the rent minimum, or because the token's issuer froze the token account of the deposit or the merchant.

A successful transaction with neither line moved nothing either: the deposit is missing, empty or holds 1 unit.
