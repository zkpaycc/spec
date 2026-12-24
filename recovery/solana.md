# Solana (`solana/1`) Offline Recovery Guide

Follow these five numbered steps to verify a `solana/1` payment ID and sweep native SOL, classic SPL Token, or Token-2022 balances without contacting any zkpay host.

---

## Step 1: Decode the Payment ID

### Manual (`decode.mjs`, zero dependencies)

```sh
node recovery/tools/decode.mjs "<zkpay1...>" --json
```

Record `networkRef` (32-byte genesis hash), `anchor` (32-byte `solana/1` program ID), `destination` (32-byte merchant pubkey), `digest` (32-byte PDA seed), and any `asset` term (`0x00 || mint[32]` for SPL Token, `0x01 || mint[32]` for Token-2022).

### CLI (`zkpay-recover`)

Requires `zkpay-recover >= 1.0.0-next.0`.

```sh
npx zkpay-recover show "<zkpay1...>" --json
```

---

## Step 2: Run the Anchor Check

Verify all four conditions against your Solana RPC before deriving or sweeping:

1. **Genesis hash**: `getGenesisHash` matches the payment ID's `networkRef`.
2. **Program account**: `getAccountInfo(programId)` is owned by `BPFLoaderUpgradeab1e11111111111111111111111` and `executable: true`. Bytes `[4..36]` give the `ProgramData` address.
3. **Frozen / immutable**: `getAccountInfo(programData)` has byte `12 == 0x00` (`upgrade_authority = None`).
   - **Pass**: Byte `12` is `0x00`.
   - **Fail**: Byte `12` is `0x01` (upgradeable). Stop immediately.
4. **Executable hash**: Strip trailing zero bytes from `programData[45..]` and compute `sha256`.
   - **Pass**: Hash equals `program_hash` in `schemes/solana-1.json`.
   - **Fail**: Stop immediately.

```sh
solana program show "$PROGRAM_ID" --url "$SOLANA_RPC_URL"
# Confirm Authority: none
```

---

## Step 3: Derive the Deposit PDA (and Token ATA) and Read Balances

The deposit address is the canonical PDA `find_program_address(["zkpay", destination, digest], program_id)`. Token deposits sit in its Associated Token Account `ATA(deposit, token_program, mint)`.

### CLI (`zkpay-recover`)

Requires `zkpay-recover >= 1.0.0-next.0`.

```sh
npx zkpay-recover address "<zkpay1...>" --rpc "$SOLANA_RPC_URL"
npx zkpay-recover balances "<zkpay1...>" --rpc "$SOLANA_RPC_URL"
```

### Manual RPC Read

```sh
solana balance "$DEPOSIT_PDA" --url "$SOLANA_RPC_URL"
spl-token balance "$MINT" --owner "$DEPOSIT_PDA" --url "$SOLANA_RPC_URL"
```

---

## Step 4: Attached Code

None required. The frozen program already lives on-chain at `$PROGRAM_ID`.

---

## Step 5: Send the Sweep

### Path A: Explorer Forward Tool (Browser)

Open the static Explorer mirror (from GitHub Releases or IPFS), navigate to `/x/<zkpay1...>`, wait for the anchor check to verify the frozen `ProgramData`, connect any Wallet Standard Solana wallet, and click **Forward**.

### Path B: `zkpay-recover` CLI

Requires `zkpay-recover >= 1.0.0-next.0`.

```sh
npx zkpay-recover sweep "<zkpay1...>" --rpc "$SOLANA_RPC_URL" --key file:/path/to/fee-payer.json
```

This sweeps the deposit's associated token accounts. To sweep another token account whose token owner is the deposit, add `--token-account <address>`, which needs a `zkpay-recover` release after 2.0.0. The mint is the one passed with `--asset`, or else the one in the payment ID.

### Instruction Reference (Manual Program Invocation)

- **Native SOL (`sweep_native`)**: data = `0x00 || digest[32]`; accounts = `[deposit (W), destination (W), treasury (W), SystemProgram (R)]`.
- **SPL Token / Token-2022 (`sweep_token`)**: data = `0x01 || digest[32]`; accounts = `[sweeper (WS), deposit (R), depositTokenAccount (W), mint (R), destination (R), destinationAta (W), treasuryAta (W), tokenProgram (R), AssociatedTokenProgram (R), SystemProgram (R), ...hookExtras (0..20, Token-2022 only)]`. `depositTokenAccount` is any token account of the mint whose token owner is the deposit, normally its associated token account. If that account is missing, empty or holds 1 unit, the instruction succeeds without a log and moves nothing.

Confirm transaction logs contain `Program data: emtwYXkuc3dlcHQ=` (`zkpay.swept`) and that `destination` received `base - ceil(base * 50 / 10000)`.
