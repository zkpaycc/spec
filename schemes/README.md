# Scheme records

Each `<family>-<n>.json` file in this directory is the normative commitment record for one immutable zkpay contract scheme (`eip155/1`, `solana/1`, `sui/1`, `tvm/1`, `near/1`, `tron/1`, and any future v2 scheme). v1 (`eip155/0`) has no record in v2.

## Schema and validation

- `schema.json` (JSON Schema Draft 2020-12) defines the shared fields, lifecycle freeze constraints, and per-family extensions.
- Run `pnpm schemes:validate` to validate all records against `schema.json`, check filename and uniqueness invariants, enforce frozen-record immutability against a base git ref (`--base-ref <ref>`), and compare each record with the GitHub release named in `contracts_release` (`--verify-releases`): the tag must still point to the recorded `commit`, and every file in `artifacts` must match its recorded `sha256` and `bytes`.
- `artifacts` lists every file in `contracts/artifacts/<family>-<n>/`. Release assets keep the same file names.
- While a scheme is a draft, `artifacts` can be newer than the testnet contracts. `anchor` and `deployments` keep describing what is deployed until the next testnet deploy updates them.
- `deploy_tx` and `deploy_block` name the transaction that created the anchor, so no deposit is older. On Sui that is the `create_registry` call. The package is published in an earlier transaction, recorded in `upgrade_cap_deleted_in`.
- Every entry in `deployments` has a matching file in `registry/data/scheme-deployments/`. `pnpm registry:validate` fails when the anchor, package, deploy transaction, deploy block or treasury differs between the two.
- Fixtures under `fixtures/valid/` and `fixtures/invalid/` exercise all six family shapes, open future-family extensibility, freeze requirements, and lifecycle immutability rules in `scripts/validate-schemes.test.ts`.

## Lifecycle and immutability

- Status progression: `draft -> frozen -> active -> issuance-closed -> recovery-only` (or `draft -> abandoned`).
- A record with status `frozen` or later must set a non-null `frozen_at` timestamp, non-empty `artifacts`, `audits`, and `pins`, a `contracts_release` with its tag and commit, and all family-specific freeze fields (`plain_send_gas_floor`, `fee_gas`, `fee_overhead`, `immutables`, `program_hash`, `merchant_leg_bounce.plus16`, `gas_floors`).
- A record with status `active` or later must have at least one entry in `deployments`.
- Once `frozen_at` is set, CI allows only two additive lifecycle updates: appending new entries to `deployments` and advancing `status` forward along `frozen -> active -> issuance-closed -> recovery-only`. Any edit to `artifacts`, `frozen_at`, `audits`, `pins`, `contracts_release`, existing deployments, or any other field fails CI.
