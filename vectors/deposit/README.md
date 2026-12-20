# Deposit-Address Golden Vectors

Deposit-address golden vectors are added per chain family by the contract tasks (`EVM-09`, `SOL-06`, `SUI-04`, and later `TON-04`, `NEAR-04`, `TRON-04`) once each family's real scheme anchor is deployed, in the schema frozen and executed by `TEST-03` (`11-testing.md`).

Format-only golden vectors (which use dummy anchors and test the ID binary codec, bech32m text layer, mistypes, digest, payment ref, marked group, and HMAC nonces) live under `vectors/format/`.
