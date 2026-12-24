# Registry

Every network, asset, scheme deployment and webhook signer that zkpay lists, mainnets and testnets.

| `data/` | Holds |
| --- | --- |
| `networks/` | Chain id and network ref, finality policy, capabilities, fee model, sweep cost and explorers |
| `assets/` | Native coins, and USDC and USDT where they are issued, with decimals and sweep thresholds |
| `scheme-deployments/` | The anchor, treasury and status of each scheme on each network |
| `webhook-signers.json` | The addresses that sign webhooks |
| `public-rpcs.json` | Fallback RPC URLs that need no key. Not part of the snapshot |

[`schema/`](schema/) has a JSON Schema for each. The data never holds a secret, and RPC URLs only in `public-rpcs.json`. `pnpm registry:validate` checks this, that each `caip2` agrees with its `networkRef` (for Sui only their form, because the name does not contain the chain id), and that each deployment agrees with its [scheme record](../schemes/README.md).

`pnpm registry:probe` reads every network and asset from its chain and prints the differences.

## Release

A signed `registry-v*` tag on `main` builds `snapshot.json`: the data as one RFC 8785 canonical JSON file, published with its sha256. `@zkpay/registry` ships that file. A stable tag is refused while a deployed network still has a `TBD-` placeholder.

## CAIP spellings

Which spellings [ChainAgnostic namespaces](https://github.com/ChainAgnostic/namespaces) publishes, and which are zkpay's own.

| Family | Network (CAIP-2) | Assets (CAIP-19) |
| --- | --- | --- |
| `eip155` | Published: `eip155:<decimal>` | Published: `erc20:0x...`, `slip44:60` |
| `tron` | Published: `tron:<decimal>` | zkpay: `trc20:<T-address>`, `trc10:<id>`, `slip44:195` |
| `solana` | Published: `solana:<first 32 base58 characters of the genesis hash>` | Published: `token:<mint>`, `slip44:501` |
| `tvm` | Published: `tvm:<signed decimal global id>` | zkpay: `jetton:0:<hex>`, `slip44:607` |
| `sui` | Published: `sui:mainnet`, `sui:testnet`, `sui:devnet` | zkpay: `coin:<percent-encoded type>`, `slip44:784` |
| `near` | zkpay: `near:<network>` | zkpay: `nep141:<account id>`, `slip44:397` |
