# Scheme records

`<family>-<n>.json` is the record of one contract scheme: how its deposit addresses are derived, what fee it takes, how it was built, the hash of every artifact, and where it is deployed. A wallet or auditor can check the contracts on chain against it.

[`schema.json`](schema.json) defines the fields. A scheme gets a record once its contract exists.

## Fields that need explaining

- The fee is `ceil(amount * fee_bps / 10000)`, and the merchant gets the rest. At 50 bps, the fee of every scheme so far, `amount / 200 + (amount % 200 == 0 ? 0 : 1)` gives the same result and cannot overflow.
- A record describes one version of a contract, the deployed one. When a draft is deployed again, `anchor`, `artifacts`, `build` and `deployments` change together, in one commit.
- On EVM chains, `anchor` holds the Keccak-256 of the factory's and the implementation's creation code. With `nick_proxy` they give both addresses, so checking an address needs no contract file. `pnpm schemes:validate` and `pnpm deposit:validate` compute them again.
- `settings_sha256` is the hash of the settings that the compiler got, as JSON with sorted keys and no spaces. For eip155/1 that is `{"evmVersion":"paris","metadata":{"appendCBOR":false,"bytecodeHash":"none"},"optimizer":{"enabled":true,"runs":200},"outputSelection":{"*":{"*":["abi","evm.bytecode.object","evm.deployedBytecode.object"]}}}`.
- `artifacts` lists every file of the `contracts` release named in `contracts_release`, under the same names. While that is `null`, no release holds the files yet.
- `deploy_tx` and `deploy_block` are the transaction that created the anchor, so no deposit is older. On Sui that is the `create_registry` call, and `upgrade_cap_deleted_in` is the earlier transaction that published the package.
- `stranded_kinds` are the assets that the contract cannot move out of a deposit address.

## Status

`draft -> frozen -> active -> issuance-closed -> recovery-only`, or `draft -> abandoned`.

A frozen record needs its artifacts, audits, pins, contracts release, `frozen_at` and the fields of its family, and an `active` one also needs a deployment. From then on only two things may change: `status` moves forward, and `deployments` gets new entries. `pnpm schemes:validate --base-ref <commit>` checks that, and `--verify-releases` compares every artifact with the GitHub release, and an EVM record with the `build.json` in it.
