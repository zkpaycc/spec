# Sui (`sui/1`) Offline Recovery Guide

Follow these five numbered steps to verify a `sui/1` payment ID and sweep both `Coin<T>` objects and SIP-58 address balances without contacting any zkpay host.

---

## Step 1: Decode the Payment ID

### Manual (`decode.mjs`, zero dependencies)

```sh
node recovery/decode.mjs "<zkpay1...>" --json
```

Record `networkRef` (4-byte prefix of base58-decoded `chainIdentifier`: `0x35834a8a` mainnet, `0x4c78adac` testnet), `anchor` (32-byte shared `Registry` object ID), `destination` (32-byte merchant address), `digest` (32-byte hex), and any UTF-8 `asset` coin type (absent for native `0x2::sui::SUI`).

### CLI (`zkpay-recover`)

```sh
npx zkpay-recover@latest show "<zkpay1...>" --json
```

---

## Step 2: Run the Anchor Check

Verify all five conditions. A public Sui GraphQL endpoint (`https://graphql.mainnet.sui.io/graphql`) answers all of them. A gRPC fullnode (`https://fullnode.mainnet.sui.io:443`) answers all but condition 3 once it has pruned the publish transaction, which takes about two weeks:

1. **Chain identifier**: First 4 bytes of base58-decoded `chainIdentifier` equal `networkRef`.
2. **Shared Registry**: Object `$ANCHOR` exists, has owner `Shared`, and its Move type is `<PACKAGE_ID>::deposit::Registry`.
3. **Immutable package**: `<PACKAGE_ID>`'s previous transaction, the one that published it, is exactly two commands: `Publish`, then `0x2::package::make_immutable` on its result. An `UpgradeCap` can be hidden inside another object, so any other shape proves nothing.
   - **Pass**: Exactly those two commands.
   - **Fail**: Any other transaction. The package may still be upgradeable. Stop immediately.
   - **No answer**: An endpoint that does not have the transaction has not failed the check. Ask the GraphQL endpoint or an archive node, and do not sweep until one of them answers.
4. **Module bytecode parity**: The on-chain `deposit` module, with its own address `<PACKAGE_ID>` replaced by `0x0`, gives the `modules.json` whose SHA-256 is in `artifacts` of `schemes/sui-1.json`. The script below checks it.
   - **Pass**: Same hash.
   - **Fail**: Stop immediately.
5. **Registry treasury**: The `treasury` field of `$ANCHOR` equals `treasury` in `schemes/sui-1.json`. Anyone can create a `Registry` in the package, and its treasury never changes.
   - **Pass**: Exact match.
   - **Fail**: Stop immediately.

```sh
sui client object "$ANCHOR" --json
```

The first command shows the `Registry` of conditions 2 and 5. For condition 4, run this in a checkout of this repo, on testnet with `https://graphql.testnet.sui.io/graphql`:

```sh
PACKAGE_ID="$PACKAGE_ID" GRAPHQL_URL=https://graphql.mainnet.sui.io/graphql node --input-type=module <<'EOF'
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const { artifacts } = JSON.parse(readFileSync('schemes/sui-1.json', 'utf8'));
const { sha256, native_hash } = artifacts.find(({ name }) => name === 'modules.json');
const query = `{ object(address: "${process.env.PACKAGE_ID}") { asMovePackage { modules { nodes { bytes } } } } }`;
const response = await fetch(process.env.GRAPHQL_URL, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ query }),
});
const { nodes } = (await response.json()).data.object.asMovePackage.modules;

const ownAddress = process.env.PACKAGE_ID.slice(2).padStart(64, '0');
const modules = nodes.map(({ bytes }) => {
  const code = Buffer.from(bytes, 'base64').toString('hex').replaceAll(ownAddress, '0'.repeat(64));
  return Buffer.from(code, 'hex').toString('base64');
});
const dependencies = [1, 2].map((id) => `0x${String(id).padStart(64, '0')}`);
const digest = [...Buffer.from(native_hash.split(':0x')[1], 'hex')];
const modulesJson = `${JSON.stringify({ modules, dependencies, digest })}\n`;
const isSame = createHash('sha256').update(modulesJson).digest('hex') === sha256;
console.log(isSame ? 'Pass' : 'Fail: another contract');
EOF
```

For condition 3, use `https://graphql.testnet.sui.io/graphql` instead on testnet:

```sh
curl -s https://graphql.mainnet.sui.io/graphql -H 'content-type: application/json' -d @- <<EOF | jq -c '.errors // .data.object.previousTransaction'
{"query":"{ object(address: \\"$PACKAGE_ID\\") { previousTransaction { digest kind { ... on ProgrammableTransaction { commands(first: 2) { pageInfo { hasNextPage } nodes { __typename ... on MoveCallCommand { function { fullyQualifiedName } arguments { ... on TxResult { cmd } } } } } } } } } }"}
EOF
```

The package is immutable only if the answer has these commands, where `cmd` 0 is the result of `Publish`:

```json
{"pageInfo":{"hasNextPage":false},"nodes":[{"__typename":"PublishCommand"},{"__typename":"MoveCallCommand","function":{"fullyQualifiedName":"0x0000000000000000000000000000000000000000000000000000000000000002::package::make_immutable"},"arguments":[{"cmd":0}]}]}
```

---

## Step 3: Derive the Deposit Address and Read Balances

The deposit address is `sui::derived_object::derive_address(registry, bcs(vector<u8>(destination || digest)))`. Sui deposits can hold funds as `Coin<T>` objects, as a SIP-58 address balance, or both simultaneously.

### CLI (`zkpay-recover`)

```sh
npx zkpay-recover@latest address "<zkpay1...>" --rpc https://fullnode.mainnet.sui.io:443
npx zkpay-recover@latest balances "<zkpay1...>" --rpc https://fullnode.mainnet.sui.io:443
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

Both sweep functions take the shared `Registry` (`&mut`) and the system `FreezeList` (`0xcf`, `&`), pay `destination` a `Coin<T>` object, and credit the fee to the address balance of the `Registry`'s `treasury` (no fee if that address is frozen in `0xcf`). `sweep_balance<T>` also takes the system `AccumulatorRoot` (`0xacc`, `&`) and sweeps the entire settled address balance with no amount argument.

### Path A: Explorer Forward Tool (Browser)

Open `https://pay.zkpay.cc/x/<zkpay1...>` or [your own build of it](README.md#choosing-a-recovery-path-easiest-first), wait for the anchor check to verify the immutable package, connect any Wallet Standard Sui wallet, and click **Forward**.

### Path B: `zkpay-recover` CLI

```sh
npx zkpay-recover@latest sweep "<zkpay1...>" \
  --rpc https://fullnode.mainnet.sui.io:443 \
  --key file:/path/to/sui-key.txt
```

It sends one transaction for each asset, and one more for every further 500 coin objects.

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

A successful transaction can still have moved nothing. Confirm that it emits `<PACKAGE_ID>::deposit::Swept` with `merchant_amount = base - ceil(base * 50 / 10000)` and `fee_amount = ceil(base * 50 / 10000)`.
