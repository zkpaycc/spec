# zkpay spec

Normative protocol specification, scheme records, network and asset registry, golden test vectors, compatibility policy, and recovery runbook for zkpay v2.

## Layout

- `id/` - Normative payment id specification (`ID-01`).
- `schemes/` - Scheme record schema and per-scheme records (`CON-01`).
- `registry/schema/` - JSON Schema definitions for registry entries, snapshots, and keyless public RPC lists (`ARCH-02`).
- `registry/data/` - Canonical network, asset, scheme deployment, and webhook signer data (`ARCH-03`).
- `vectors/format/` - Payment id format golden vectors (`ID-06`).
- `vectors/deposit/` - Deposit address derivation golden vectors (`TEST-03`).
- `vectors/fee/` - Shared fee math and leg conformance vectors (`CON-02`).
- `vectors/webhooks/` - Webhook receiver conformance vectors (`WH-06`).
- `recovery/` - Offline recovery runbook and zero-dependency tools (`CON-05`).
- `wallet-integration/` - Wallet parser specification (`WAL-09`).
- `COMPATIBILITY.md` - Versioning, additive compatibility, and scheme lifecycle policy (`ARCH-05`).

## Toolchain

Requires Node.js 26 (`.nvmrc`) and pnpm (`packageManager` in `package.json`).

```bash
pnpm install --frozen-lockfile
pnpm check:tsconfigs
pnpm lint
pnpm typecheck
pnpm test
```

## License

Apache License 2.0. See [LICENSE](LICENSE). Contract bytecode committed to this repository in later tasks stays under the `zkpaycc/contracts` license in its own folder.
