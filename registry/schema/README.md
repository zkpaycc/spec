# Registry schemas

JSON Schema (Draft 2020-12) definitions for the canonical zkpay registry (`D-97`, `D-155`, `D-170`, `ARCH-02`):

- `network.json`: per-network metadata (`caip2`, open `family`, payload `networkRef` hex bytes, `finality` policy with open `kind` and positive `reorgWindow`, open `capabilities`, and `explorers` path templates).
- `asset.json`: official native and token asset metadata (`id`, `network`, open `standard`, `contract`, `decimals`, `symbol`, `sweepThreshold`, optional `tokenProgram` and `costInputs`).
- `scheme-deployment.json`: per-network scheme deployment (`caip2`, `scheme`, open `status`, `anchor`, `deployTx`, `deployBlock`, `treasury`). `TBD-<task id>` placeholders are allowed only while `status` is `"planned"`.
- `webhook-signer.json`: public operator EIP-712 webhook signing addresses (`address`, open `environment`, open `status`).
- `snapshot.json`: top-level canonical RFC 8785 (JCS) snapshot shape `{ specRef, networks, assets, schemeDeployments, webhookSigners }` (no wallet registry per `D-155`).
- `public-rpcs.json`: separate non-hashed keyless public fallback RPC URL list excluded from `SNAPSHOT_SHA256` (`D-170`).

## Validation

Run `pnpm registry:validate` (Ajv 8 `ajv/dist/2020` + `ajv-formats`) to validate `registry/data/` and enforce:

- CAIP-2 consistency with payload `networkRef` bytes for pure-function families (`eip155`, `tron`, `solana`, `tvm`, `near`).
- Prohibition of RPC URLs and secret/key-like field names anywhere in canonical registry data.
- Cross-reference integrity and uniqueness within `snapshot.json`.

## ChainAgnostic Namespaces Verification (`ID-07`)

Checked against `github.com/ChainAgnostic/namespaces` at commit `30e7faf3b61dc96fdf69117be91f330686859aaf` (2026-12-13, verified 2026-12-20):

| Family | Published CAIP-2 | Published CAIP-19 | zkpay spelling used |
| --- | --- | --- | --- |
| `eip155` | Yes (`eip155:<decimal>`) | Yes (`erc20:0x...`, `slip44:60`) | Published CAIP-2 & CAIP-19 |
| `tron` | Yes (`tron:<decimal>`, e.g. `tron:728126428`, PR #170) | No | Published CAIP-2 (`tron:<decimal>`); zkpay asset spellings `trc20:<T-addr>`, `trc10:<id>`, `slip44:195` |
| `solana` | Yes (`solana:<first 32 base58 chars of genesisHash>`) | Yes (`token:<mint>`, `slip44:501`) | Published CAIP-2 & CAIP-19 |
| `tvm` | Yes (`tvm:<signed decimal global_id>`, e.g. `tvm:-239`) | No | Published CAIP-2; zkpay asset spellings `jetton:0:<hex>`, `slip44:607` |
| `sui` | Yes (`sui:mainnet`, `sui:testnet`, `sui:devnet`) | No | Published CAIP-2 (resolved from `@zkpay/registry`); zkpay asset spellings `coin:<percent-encoded>`, `slip44:784` |
| `near` | No namespace published | No | zkpay spellings `near:<network>`, `nep141:<accountId>`, `slip44:397` |
