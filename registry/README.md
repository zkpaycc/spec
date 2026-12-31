# Registry

Every network, asset, scheme deployment and webhook signer that zkpay lists, mainnets and testnets.

| `data/` | Holds |
| --- | --- |
| `config.json` | Single canonical source for all chains (shared `family`, `finality`, `fees`), networks (with `slug`), nested scheme deployments, nested assets, and webhook signers |
| `public-rpcs.json` | Fallback RPC URLs that need no key. Not part of the snapshot |

[`schema/`](schema/) has a JSON Schema for each entry type and for `config.json`. The data never holds a secret, and RPC URLs only in `public-rpcs.json`. `pnpm registry:validate` enforces:

- only `config.json` and `public-rpcs.json` exist under `registry/data/`;
- `family`, `finality`, and `fees` live once per chain group (never repeated on mainnet/testnet entries);
- for `kind: "depth"`, `blockTimeMs` is present, `estimatedSeconds` is omitted in `config.json` (derived when building the snapshot), and `reorgWindow >= value`;
- every `caip2` is unique and agrees with its `networkRef` (for Sui only their form, because the name does not contain the chain id), and every network `slug` is unique;
- every deployment agrees with its [scheme record](../schemes/README.md).

`pnpm registry:probe` reads every network and asset from its chain, prints the differences and fails when it finds one.

## Release

A signed `registry-v*` tag on `main` builds `snapshot.json`: the expanded data as one RFC 8785 canonical JSON file, published with its sha256. `@zkpay/registry` ships that file. A stable tag is refused while a deployed network still has a `TBD-` placeholder.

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
