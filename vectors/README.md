# Test vectors

Known answers to test an implementation against. They do not come from the SDK, so they can catch a bug in it.

| Folder | Tests | Made by |
| --- | --- | --- |
| `format/` | Encoding and decoding of ids: valid, rejected and mistyped ids, payment refs and marked groups | `pnpm gen:format`, from an encoder written apart from the SDK |
| `deposit/` | The anchor check and the deposit address, one file per scheme and network | `pnpm gen:deposit`, which pays and sweeps every payable case on a testnet |
| [`webhooks/`](webhooks/README.md) | Webhook signatures | The production signer |

## Format

Every rejected case names the rule in [`id/SPEC.md`](../id/SPEC.md) it breaks and the error code. A decoder must return that code. The valid cases include ids of schemes and families that nobody knows yet: a decoder must split their fields, and check only the network ref when it knows the family. `SHA256SUMS` lists the hash of each file.

## Deposit

- `anchorCheck` is the result of the check. A case with `unsupported` must never show an address.
- `chainRead` holds the chain data that the check reads, so it can be replayed offline. For Sui, `getPublishTransaction` has the BCS of the `TransactionData` that published each package, as base64. In `foreign-package-refused` it is what a lying node could answer: a package with the same code, named as the one of our `Registry`.
- `provedBy` names the payment and sweep transactions on the testnet. An `unsupported` case has none.
- The nonce is the first 16 bytes of `sha256("zkpay/deposit-vector/" + scheme + "/" + network + "/" + name)`.

`pnpm deposit:validate` derives every address again with a reference that imports no chain library. `pnpm deposit:verify-proofs` reads the recorded transactions and chain data again, which CI does every week.

To generate a file again after a redeploy, first update the deployment in `schemes/` and `registry/data/config.json`. This spends testnet gas from the key in the environment variable that the driver names, and reads the contract files from a `contracts` checkout next to this repo. See [`tools/deposit-vectors/drivers/`](../tools/deposit-vectors/drivers/):

```sh
DEPOSIT_VECTORS_RPC_URLS='{"eip155:11155111":"https://..."}' pnpm gen:deposit --scheme eip155/1 --network eip155:11155111
```

For Sui the URL is a gRPC full node when generating, and a GraphQL endpoint when verifying. To try the Sui driver on a local network first, with throwaway keys:

```sh
SUI_BIN=/path/to/sui CONTRACTS_DIR=../contracts pnpm exec vitest run tools/deposit-vectors/drivers/sui.localnet.test.ts
```
