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
