# Payment ID Specification

This directory holds the normative zkpay v2 payment ID specification and its append-only registries:

- [`SPEC.md`](SPEC.md): Normative format `0x02` specification (payload layout, per-family field encodings, term registry rules, canonical rules `P1`..`P13` and `F-<family>-<n>`, digest and payment ref definitions, and bech32m text rules `T1`..`T7`).
- [`families.csv`](families.csv): Append-only family code registry.
- [`terms.csv`](terms.csv): Append-only TLV term tag registry.
- [`CHANGELOG.md`](CHANGELOG.md): Release history (`id-vX.Y.Z`) and byte-rule immutability policy.

Registry format and append-only invariants are verified in CI by [`scripts/check-registries.mjs`](../scripts/check-registries.mjs).
