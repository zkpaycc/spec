# Recovery on Sui (`sui/1`)

How to check a `sui/1` payment id and sweep its coins without zkpay. The manual commands use the `sui` command line client, `curl` and `jq`. Point `sui` at the right network first, for example with `sui client switch --env testnet`. Sweeping coin objects by hand also needs the packages of this repo (`pnpm install`).

A deposit can hold money in two forms, and each has its own sweep: `Coin<T>` objects, and an address balance (SIP-58).

## Step 1: Decode the payment id

Run every command of this guide in one shell, in a checkout of this repo.

```sh
ID="<zkpay1...>"
node recovery/decode.mjs "$ID"

field() { node recovery/decode.mjs "$ID" --json | node -p "JSON.parse(require('fs').readFileSync(0)).$1"; }
ANCHOR=$(field anchor)
DESTINATION=$(field destination)
DIGEST=$(field digest)
DIGEST_BYTES=$(node -p "[...Buffer.from('${DIGEST#0x}', 'hex')].join()")
```

`networkRef` is `0x35834a8a` for mainnet and `0x4c78adac` for testnet, `anchor` the object id of the shared `Registry`, and `destination` the merchant's address. `DIGEST_BYTES` is the digest as a list of numbers, which `sui client ptb` needs. An asset other than SUI shows up in the terms with tag `0x01`, as the hex of its coin type.

`npx zkpay-recover@latest show "$ID" --json` shows the same.

## Step 2: Run the anchor check

All five must hold. If one does not, stop: don't sweep, and don't send money to the id.

1. The first 4 bytes of the chain identifier, decoded from base58, equal `networkRef`.
2. The object `$ANCHOR` exists, is shared, and has the type `<PACKAGE_ID>::deposit::Registry`.
3. The transaction that published `<PACKAGE_ID>` is exactly two commands: `Publish`, then `0x2::package::make_immutable` on its result. After any other transaction somebody may still be able to change the package, because an `UpgradeCap` can be hidden inside another object.
4. The on-chain `deposit` module, with its own address `<PACKAGE_ID>` replaced by `0x0`, gives the `modules.json` whose SHA-256 is in `artifacts` of [`schemes/sui-1.json`](../schemes/sui-1.json).
5. The `treasury` of the `Registry` equals `treasury` in `schemes/sui-1.json`. Anyone can create a `Registry` in the package, and its treasury never changes.

This command shows the owner, the type and the treasury for 2 and 5. The type begins with the package id:

```sh
sui client object "$ANCHOR" --json
PACKAGE_ID=0x...
```

The other checks ask a GraphQL endpoint, because public full nodes drop the publish transaction after about two weeks:

```sh
# On testnet: https://graphql.testnet.sui.io/graphql
GRAPHQL_URL=https://graphql.mainnet.sui.io/graphql
```

Check 3 reads the commands of the publish transaction:

```sh
curl -s "$GRAPHQL_URL" -H 'content-type: application/json' -d @- <<EOF | jq -c '.errors // .data.object.previousTransaction'
{"query":"{ object(address: \\"$PACKAGE_ID\\") { previousTransaction { digest kind { ... on ProgrammableTransaction { commands(first: 2) { pageInfo { hasNextPage } nodes { __typename ... on MoveCallCommand { function { fullyQualifiedName } arguments { ... on TxResult { cmd } } } } } } } } } }"}
EOF
```

It passes only if the answer has these commands, where `cmd` 0 is the result of `Publish`:

```json
{"pageInfo":{"hasNextPage":false},"nodes":[{"__typename":"PublishCommand"},{"__typename":"MoveCallCommand","function":{"fullyQualifiedName":"0x0000000000000000000000000000000000000000000000000000000000000002::package::make_immutable"},"arguments":[{"cmd":0}]}]}
```

An endpoint that does not have the transaction leaves the check open. Ask another one, for example an archive node, and don't sweep before one of them answers.

Check 4 prints `Pass` or `Fail`:

```sh
PACKAGE_ID="$PACKAGE_ID" GRAPHQL_URL="$GRAPHQL_URL" node --input-type=module <<'EOF'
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

## Step 3: Derive the deposit address and read its balances

The deposit address is `sui::derived_object::derive_address(registry, bcs(vector<u8>(destination || digest)))`.

With `zkpay-recover`, on testnet with `https://fullnode.testnet.sui.io:443`:

```sh
npx zkpay-recover@latest address "$ID" --rpc https://fullnode.mainnet.sui.io:443
npx zkpay-recover@latest balances "$ID" --rpc https://fullnode.mainnet.sui.io:443
```

With `sui`, let the contract derive the address in a dry run. It pretends to send a coin there, so the address shows up as the owner of the created coin:

```sh
sui client ptb \
  --move-call "${PACKAGE_ID}::deposit::deposit_address" "@${ANCHOR}" "@${DESTINATION}" "vector[${DIGEST_BYTES}]" \
  --assign deposit \
  --split-coins gas "[1]" \
  --assign coin \
  --transfer-objects "[coin]" deposit \
  --dry-run

DEPOSIT=0x...
sui client balance "$DEPOSIT"
sui client objects "$DEPOSIT"
```

## Step 4: Attached code

Nothing to do on Sui. The package is already on chain at `$PACKAGE_ID`.

## Step 5: Send the sweep

### In a browser

Open `https://pay.zkpay.cc/x/<zkpay1...>` or [your own build of it](README.md#ways-to-sweep-easiest-first). Wait until the contract check passes, connect a Sui wallet and click "Forward".

### With `zkpay-recover`

```sh
npx zkpay-recover@latest sweep "$ID" \
  --rpc https://fullnode.mainnet.sui.io:443 \
  --key file:/path/to/sui-key.txt
```

It sends one transaction for each asset, and one more for every further 500 coin objects.

### With `sui client ptb`

`COIN_TYPE` is the type of the coin. The object at `0xcf` is the system's list of frozen addresses, and the one at `0xacc` its record of address balances.

`sweep_balance` moves the whole address balance:

```sh
COIN_TYPE=0x2::sui::SUI

sui client ptb \
  --move-call "${PACKAGE_ID}::deposit::sweep_balance" \
    "<${COIN_TYPE}>" \
    "@${ANCHOR}" \
    "@0x00000000000000000000000000000000000000000000000000000000000000cf" \
    "@0x0000000000000000000000000000000000000000000000000000000000000acc" \
    "@${DESTINATION}" \
    "vector[${DIGEST_BYTES}]"
```

`sweep_coins` moves coin objects. `sui client ptb` can't pass them on, so a script builds the transaction, with `DEPOSIT` from step 3. It leaves out coins that somebody sent as party objects: a deposit can never receive one, and the network refuses a transaction that names one.

```sh
# On testnet: https://fullnode.testnet.sui.io:443
RPC_URL=https://fullnode.mainnet.sui.io:443
SENDER=$(sui client active-address)
export RPC_URL SENDER PACKAGE_ID ANCHOR DESTINATION DIGEST DEPOSIT COIN_TYPE

TRANSACTION=$(node --input-type=module <<'EOF'
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Transaction } from '@mysten/sui/transactions';

const { RPC_URL, SENDER, PACKAGE_ID, ANCHOR, DESTINATION, DIGEST, DEPOSIT, COIN_TYPE } = process.env;
const client = new SuiGrpcClient({ network: 'mainnet', baseUrl: RPC_URL });
const { objects } = await client.listCoins({ owner: DEPOSIT, coinType: COIN_TYPE, limit: 100 });
const receivable = objects.filter(({ owner }) => owner.$kind === 'AddressOwner');

const transaction = new Transaction();
transaction.setSender(SENDER);
const coins = transaction.makeMoveVec({
  type: `0x2::transfer::Receiving<0x2::coin::Coin<${COIN_TYPE}>>`,
  elements: receivable.map((coin) => transaction.receivingRef(coin)),
});
transaction.moveCall({
  target: `${PACKAGE_ID}::deposit::sweep_coins`,
  typeArguments: [COIN_TYPE],
  arguments: [
    transaction.object(ANCHOR),
    transaction.object('0xcf'),
    coins,
    transaction.pure.address(DESTINATION),
    transaction.pure.vector('u8', Buffer.from(DIGEST.slice(2), 'hex')),
  ],
});
console.log(Buffer.from(await transaction.build({ client })).toString('base64'));
EOF
)
sui client serialized-tx "$TRANSACTION"
```

The last command signs with the active address of `sui` and sends. One transaction takes up to 100 coin objects. If the deposit held more of this type, run all of it again.

### Check the result

A successful transaction can still have moved nothing, because a balance of 0 or 1 unit stays where it is. Look for the event `<PACKAGE_ID>::deposit::Swept`. Of a balance of `base`, the merchant gets `merchant_amount = base - ceil(base * 50 / 10000)` as a coin object, and `fee_amount` goes to the address balance of the treasury.

### If the issuer of a coin has blocked zkpay

The issuer of a regulated coin can block addresses. When it blocks the treasury, the fee is 0 and the merchant gets everything. Sui has two lists for this. With `FreezeList` the commands stay as they are. With the older `DenyList` a sweep fails with `AddressDeniedForCoin`. If that error names the treasury, put this call in front of `sweep_balance`:

```sh
  --move-call "${PACKAGE_ID}::deposit::waive_fee_if_denied" \
    "<${COIN_TYPE}>" \
    "@${ANCHOR}" \
    "@0x0000000000000000000000000000000000000000000000000000000000000403" \
```

In the script, the same call goes above the one of `sweep_coins`:

```js
transaction.moveCall({
  target: `${PACKAGE_ID}::deposit::waive_fee_if_denied`,
  typeArguments: [COIN_TYPE],
  arguments: [transaction.object(ANCHOR), transaction.object('0x403')],
});
```

Don't add it before you see the error, because it fails for a coin that has moved from `DenyList` to `FreezeList`.
