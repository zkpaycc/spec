# Sui (`sui/1`) Offline Recovery Guide

Follow these five numbered steps to verify a `sui/1` payment ID and sweep both `Coin<T>` objects and SIP-58 address balances without contacting any zkpay host (`TEST-16`).

---

## Step 1: Decode the Payment ID

### Manual (`decode.mjs`, zero dependencies)

```sh
node recovery/tools/decode.mjs "<zkpay1...>" --json
```

Record `networkRef` (4-byte prefix of base58-decoded `chainIdentifier`: `0x35834a8a` mainnet, `0x4c78adac` testnet), `anchor` (32-byte shared `Registry` object ID), `destination` (32-byte merchant address), `digest` (32-byte hex), and any UTF-8 `asset` coin type (absent for native `0x2::sui::SUI`).

### CLI (`zkpay-recover`)

Requires `zkpay-recover >= 1.0.0-next.0`.

```sh
npx zkpay-recover show "<zkpay1...>" --json
```

---

## Step 2: Run the Anchor Check

Verify all four conditions against a public Sui GraphQL (`https://graphql.mainnet.sui.io/graphql`) or gRPC fullnode (`https://fullnode.mainnet.sui.io:443`) endpoint:

1. **Chain identifier**: First 4 bytes of base58-decoded `chainIdentifier` equal `networkRef`.
2. **Shared Registry**: Object `$ANCHOR` exists, has owner `Shared`, and its Move type is `<PACKAGE_ID>::deposit::Registry`.
3. **Immutable package (zero live `UpgradeCap`)**: Inspect `<PACKAGE_ID>`'s `previousTransaction` effects — confirm zero surviving `0x2::package::UpgradeCap` objects were created (in single-PTB publish + `0x2::package::make_immutable`, only the immutable package and shared `Registry` are created).
   - **Pass**: Zero live `UpgradeCap` objects exist.
   - **Fail**: An active `UpgradeCap` exists. Stop immediately.
4. **Module bytecode parity**: On-chain `deposit` module bytes equal committed `contracts/artifacts/sui-1/modules.json` after substituting `<PACKAGE_ID>` for self-address `0x0`.
   - **Pass**: Exact byte match.
   - **Fail**: Stop immediately.

```sh
sui client object "$ANCHOR" --json
sui client object "$PACKAGE_ID" --json
```

---

## Step 3: Derive the Deposit Address and Read Balances

The deposit address is `sui::derived_object::derive_address(registry, bcs(vector<u8>(destination || digest)))`. Sui deposits can hold funds as `Coin<T>` objects, as a SIP-58 address balance, or both simultaneously.

### CLI (`zkpay-recover`)

Requires `zkpay-recover >= 1.0.0-next.0`.

```sh
npx zkpay-recover address "<zkpay1...>" --rpc https://fullnode.mainnet.sui.io:443
npx zkpay-recover balances "<zkpay1...>" --rpc https://fullnode.mainnet.sui.io:443
```

### Manual Simulation Check (`sui client ptb`)

```sh
sui client ptb \
  --move-call "${PACKAGE_ID}::deposit::deposit_address" "@${ANCHOR}" "@${DESTINATION}" "vector[${DIGEST_BYTES}]" \
  --dry-run --json
```

---

## Step 4: Attached Code

None required. The immutable Move package already lives on-chain at `$PACKAGE_ID`.

---

## Step 5: Send the Sweep

Both sweep functions take the shared `Registry` (`&mut`), the system `FreezeList` (`0xcf`, `&`), and deliver `Coin<T>` payouts to `destination` and `TREASURY` (skipping the fee leg if `TREASURY` is frozen in `0xcf`). `sweep_balance<T>` also takes the system `AccumulatorRoot` (`0xacc`, `&`) and sweeps the entire settled address balance with no amount argument.

### Path A: Explorer Forward Tool (Browser)

Open the static Explorer mirror (from GitHub Releases or IPFS), navigate to `/x/<zkpay1...>`, wait for the anchor check to verify the immutable package, connect any Wallet Standard Sui wallet, and click **Forward**.

### Path B: `zkpay-recover` CLI

Requires `zkpay-recover >= 1.0.0-next.0`.

```sh
npx zkpay-recover sweep "<zkpay1...>" \
  --rpc https://fullnode.mainnet.sui.io:443 \
  --key file:/path/to/sui-key.txt
```

### Path C: Manual (`sui client ptb`)

```sh
# Sweep full settled SIP-58 address balance for coin type $COIN_TYPE (e.g. 0x2::sui::SUI):
sui client ptb \
  --move-call "${PACKAGE_ID}::deposit::sweep_balance" \
    "<${COIN_TYPE}>" \
    "@${ANCHOR}" \
    "@0x00000000000000000000000000000000000000000000000000000000000000cf" \
    "@0x0000000000000000000000000000000000000000000000000000000000000acc" \
    "@${DESTINATION}" \
    "vector[${DIGEST_BYTES}]"

# Sweep Coin<T> objects owned by the deposit address:
sui client ptb \
  --make-move-vec "<0x2::transfer::Receiving<0x2::coin::Coin<${COIN_TYPE}>>>" "[@${COIN_OBJECT_ID}]" \
  --assign coins \
  --move-call "${PACKAGE_ID}::deposit::sweep_coins" \
    "<${COIN_TYPE}>" \
    "@${ANCHOR}" \
    "@0x00000000000000000000000000000000000000000000000000000000000000cf" \
    "@${DESTINATION}" \
    "vector[${DIGEST_BYTES}]" \
    coins
```

Confirm the transaction emits `<PACKAGE_ID>::deposit::Swept` with `merchant_amount = base - ceil(base * 50 / 10000)` and `fee_amount = ceil(base * 50 / 10000)`.
