# Payment ID Specification Changelog

## Immutability Policy

1. A published byte rule in `id/SPEC.md` MUST NEVER change. Changes are strictly additive (new family codes, new schemes, new term tags, or a new format byte).
2. Rule IDs (`P1`..`P13`, `F-<family>-<n>`, `T1`..`T7`), family codes in `id/families.csv`, and term tags in `id/terms.csv` MUST NEVER be renumbered, edited in meaning, or reused.
3. Rows `0x00` and `0xff` in `id/families.csv` and `0x00` in `id/terms.csv` MUST NEVER change.
4. Releases of the payment ID specification are tagged `id-vX.Y.Z` (e.g. `id-v1.0.0`). Consumers pin a release tag or commit SHA; `scripts/check-registries.mjs` enforces append-only registry immutability in CI independent of git tags.

## Unreleased (`id-v1.0.0` candidate)

- Initial normative specification (`id/SPEC.md`) for format `0x02`, covering payload layout, canonical rules (`P1`..`P13`), six launch-encoding families (`eip155`, `tron`, `solana`, `tvm`, `sui`, `near`) with `F-<family>-1..4` rules (`F-tvm-3` exact 32 bytes / no bound memo, `F-sui-4` pinned to `@mysten/sui` `3.2.0` `normalizeStructTag`, `F-near-3`/`F-near-4` verified against `near-account-id` `3.0.0`), core terms (`0x01`..`0x03`), `digest` and `paymentRef`, and bech32m text decoding (`T1`..`T7`).
- Initial append-only registries `id/families.csv` and `id/terms.csv` with `scripts/check-registries.mjs` CI enforcement.
