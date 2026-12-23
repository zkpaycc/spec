# zkpay spec

Normative protocol specification, scheme records, network and asset registry, golden test vectors, compatibility policy, and recovery runbook for zkpay v2.

## Layout

- `id/`: the normative payment id specification with its family and term registries.
- `schemes/`: the scheme record schema and one record per scheme.
- `registry/schema/`: JSON Schemas for the registry.
- `registry/data/`: network, asset, scheme deployment and webhook signer data.
- `registry/scripts/`, `registry/probes/`: registry tooling and the chain readings it records.
- `vectors/format/`: payment id format golden vectors.
- `vectors/deposit/`: deposit address golden vectors.
- `vectors/fee/`: fee math and leg conformance vectors.
- `vectors/webhooks/`: webhook receiver conformance vectors and sample receivers.
- `recovery/`: the offline recovery runbook and its decoder.
- `scripts/`, `tools/`: repository checks and deposit vector tooling.
- `COMPATIBILITY.md`: versioning, additive compatibility and scheme lifecycle policy.

## Toolchain

Requires Node.js 26 (`.nvmrc`), pnpm (`packageManager` in `package.json`) and Python 3 for the Python webhook sample.

```bash
pnpm install --frozen-lockfile
pnpm check:tsconfigs
pnpm lint
pnpm typecheck
pnpm test
pnpm schemes:validate
pnpm registry:validate
pnpm deposit:validate
python3 -m unittest discover -s vectors/webhooks/samples/python
```

`recovery/tools/` is a separate package with its own `pnpm install`, `pnpm typecheck` and `pnpm lint`.

## License

Apache License 2.0. See [LICENSE](LICENSE). Contract bytecode stored here stays under the license of `zkpaycc/contracts`.
