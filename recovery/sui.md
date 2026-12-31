# Recovery on Sui (`sui/1`)

How to check a `sui/1` payment id and sweep its coins without zkpay. The manual commands use the `sui` command line client. Point it at the right network first, for example with `sui client switch --env testnet`. The anchor check and sweeping coin objects by hand also need the packages of this repo (`pnpm install`).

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

All four must hold. If one does not, stop: don't sweep, and don't send money to the id.

1. The first 4 bytes of the chain identifier, decoded from base58, equal `networkRef`.
2. The object `$ANCHOR` exists, is shared, and has the type `<PACKAGE_ID>::deposit::Registry`.
3. One transaction created `<PACKAGE_ID>` and, right after it, `$ANCHOR`. Sui makes the id of a new object from its transaction: `blake2b256(0xf1 || transaction digest || n)`, where `n` is the number of ids that the transaction made before, as a little-endian `u64`. For the package `n` is 0. It is 1 when the transaction lists no gas coins, because an address balance pays then, and Sui first makes a coin of it. A list that starts with a reservation of an address balance has the same effect. Neither the Sui CLI nor the TypeScript SDK publishes that way, and the script refuses it.
4. That transaction has no inputs and exactly two commands: `Publish` with the code of the `modules.json` whose SHA-256 is in `artifacts` of [`schemes/sui-1.json`](../schemes/sui-1.json), then `0x2::package::make_immutable` on its `Result(0)`. After any other transaction somebody may still be able to change the package, because an `UpgradeCap` can be hidden inside another object.

`$ANCHOR` comes from the payment id, and nobody can make another transaction that gives the same id. So checks 3 and 4 hold even when the server that answers is lying.

They prove what the contract does, not whose it is. Anyone can publish the same code, and a sweep there pays the merchant just the same, only the fee goes to somebody else. The packages of zkpay are in `deployments` of the same file.

The first command prints the 4 bytes for 1 after `Hex:`. The second shows the owner and the type for 2, and the type begins with the package id:

```sh
sui client chain-identifier
sui client object "$ANCHOR" --json
PACKAGE_ID=0x...
```

The script for 3 and 4 prints `Pass` or the check that failed. It asks a GraphQL endpoint, because public full nodes drop the publish transaction after about two weeks:

```sh
# On testnet: https://graphql.testnet.sui.io/graphql
GRAPHQL_URL=https://graphql.mainnet.sui.io/graphql

PACKAGE_ID="$PACKAGE_ID" ANCHOR="$ANCHOR" GRAPHQL_URL="$GRAPHQL_URL" node --input-type=module <<'EOF'
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { Transaction } from '@mysten/sui/transactions';
import { normalizeSuiAddress, toHex } from '@mysten/sui/utils';
import { blake2b } from '@noble/hashes/blake2.js';

const packageId = normalizeSuiAddress(process.env.PACKAGE_ID);
const query = `{ object(address: "${packageId}") { previousTransaction { transactionBcs } } }`;
const response = await fetch(process.env.GRAPHQL_URL, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ query }),
});
const transactionBcs = (await response.json()).data?.object?.previousTransaction?.transactionBcs;
if (!transactionBcs) {
  console.log('This server does not have the package or its transaction. Ask another one.');
  process.exit(1);
}
const transaction = Buffer.from(transactionBcs, 'base64');

const hash = (...parts) => blake2b(Buffer.concat(parts.map((part) => Buffer.from(part))), { dkLen: 32 });
const digest = hash('TransactionData::', transaction);
const createdId = (n) => `0x${toHex(hash([0xf1], digest, [n, 0, 0, 0, 0, 0, 0, 0]))}`;
const { inputs, commands, gasData } = Transaction.from(transaction).getData();
const packageNumber = gasData.payment.length === 0 ? 1 : 0;
const isSameTransaction =
  createdId(packageNumber) === packageId && createdId(packageNumber + 1) === process.env.ANCHOR;

const { artifacts } = JSON.parse(readFileSync('schemes/sui-1.json', 'utf8'));
const { sha256, native_hash } = artifacts.find(({ name }) => name === 'modules.json');
const [publish, ...others] = commands;
const packageDigest = [...Buffer.from(native_hash.split(':0x')[1], 'hex')];
const modulesJson = `${JSON.stringify({ ...publish.Publish, digest: packageDigest })}\n`;
const makeImmutable = new Transaction();
makeImmutable.moveCall({
  target: '0x2::package::make_immutable',
  arguments: [{ $kind: 'Result', Result: 0 }],
});
const isOurPublish =
  createHash('sha256').update(modulesJson).digest('hex') === sha256 &&
  inputs.length === 0 &&
  isDeepStrictEqual(others, makeImmutable.getData().commands);

if (!isSameTransaction) console.log('Fail: check 3');
else console.log(isOurPublish ? 'Pass' : 'Fail: check 4');
EOF
```

An endpoint that does not have the transaction leaves the check open. Ask another one, for example an archive node, and don't sweep before one of them answers.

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

`COIN_TYPE` is the type of the coin, and the object at `0xacc` the system's record of address balances.

`sweep_balance` moves the whole address balance:

```sh
COIN_TYPE=0x2::sui::SUI

sui client ptb \
  --move-call "${PACKAGE_ID}::deposit::sweep_balance" \
    "<${COIN_TYPE}>" \
    "@${ANCHOR}" \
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

A successful transaction can still have moved nothing, because a balance of 0 or 1 unit stays where it is. Look for the event `<PACKAGE_ID>::deposit::Swept`. Of a balance of `base`, the merchant gets `merchant_amount = base - ceil(base * 50 / 10000)` as a coin object, and `fee_amount` stays in the contract.

### If the sweep fails

A failed transaction moves nothing, so the money is still at the deposit address.

- `ExecutionCancelledDueToSharedObjectCongestion`: too many payments used the `Registry` at that moment. Sweep again. For coin objects, run the whole script again, because a transaction can't be sent twice.
- `AddressDeniedForCoin` or `Address 0x... is denied for coin`: the issuer of the coin has blocked the address in the message. If that is the wallet that sends, sweep from another one. If it is the deposit, the merchant or the `Registry`, the sweep works again when the issuer lifts the block.
- `CoinTypeGlobalPause` or `Coin type is globally paused for use`: the issuer has paused the coin for everybody. The sweep works again after the pause.
