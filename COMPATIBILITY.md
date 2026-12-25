# Compatibility

Nothing zkpay adds may break a payment id, link, SDK integration or webhook consumer that already exists. An issued id stays payable and sweepable for as long as its chain runs.

This policy covers payment id format `0x02` and API `/v2`. zkpay v1 is retired, and nothing here reads it.

It holds from the first release for mainnets. Until then zkpay runs on testnets only, and the API, the webhooks, the SDK and the testnet contracts can still change.

## What may change

| Part | Where it lives | May be added | Never changes | What an older reader does with something new |
| --- | --- | --- | --- | --- |
| Format | Payload byte 0 | A new format byte | The layout and rules of a published format | Refuses an unknown format byte with `ID_FORMAT`. A decoder keeps every published format forever |
| Family | [`id/families.csv`](id/families.csv) | A new code, a new status, an encoding for a `draft` or `none` network ref | A published code, name or encoding | Decodes the id and its digest, and refuses to derive an address |
| Scheme | [`schemes/`](schemes/README.md) | A new scheme number, for any change to contract code, derivation, sweep ABI, fee or treasury | A frozen record, except new deployments and a later status | Same as an unknown family. When the anchor check of a known scheme fails, it never shows an address |
| Terms | [`id/terms.csv`](id/terms.csv) | Optional tags `0x04` to `0x7f`, must-understand tags `0x80` to `0xff` | A published tag, its range or its encoding. The core tags `0x01` to `0x03` are closed | Ignores an unknown optional tag, and marks an id with an unknown must-understand tag as not payable |
| Network | [`registry/data/`](registry/README.md) | A network in an existing family | The link between a `caip2` and its `networkRef` | Keeps working for the networks it knows |
| Registry snapshot | `registry-v*` tags | A new snapshot | The bytes of a published snapshot | Keeps using the snapshot it pinned |
| HTTP API | `/v2` | Endpoints, optional request fields, response fields, enum values | A path, field, type or documented enum value is never removed, and accepted input never gets narrower. That needs `/v3` | Ignores unknown fields and accepts unknown enum values |
| Webhooks | Envelope version, pinned per endpoint | Optional fields and event types | A field in a pinned version, or the signing domain | Ignores unknown events and fields. An endpoint stays on its version until the merchant changes it |
| SDK | npm semver | Adapters and subpaths | Support for a frozen scheme once shipped | Derives the same addresses in every minor and patch release |

Statuses, families, asset standards, finality kinds and event types are open strings. A reader must accept a value it does not know.

A deprecated API route or field sends the `Deprecation` and `Sunset` headers for at least 90 days before a new major version removes it.

## Life of a deployment

`planned -> active -> issuance-closed -> recovery-only`, and never backwards.

- `planned`: recorded before it is deployed. The only status that may hold `TBD-` placeholders. No id is issued.
- `active`: deployed and verified on chain. Ids are issued.
- `issuance-closed`: no new ids. Existing ids stay payable, and zkpay still sweeps them when the fee covers the cost.
- `recovery-only`: zkpay has stopped serving the network. Anyone with the id can still sweep it, see [`recovery/`](recovery/README.md).

## What an addition needs

| Addition | Needs |
| --- | --- |
| Family | A code, its `F-<family>` rules in [`id/SPEC.md`](id/SPEC.md), format vectors, and everything a scheme and a network need |
| Scheme | A record in `schemes/`, deposit vectors, a recovery page or a section in the family's page, and support in the family's `@zkpay/sdk/<x>` adapter next to every earlier scheme. The adapter passes the `@zkpay/core/testing` conformance suite and the deposit vectors |
| Network | Files in `registry/data/`, checked against the chain with `pnpm registry:probe` |
| Asset | A file in `registry/data/assets/`, with the contract from the issuer and the decimals from the chain. A token that is not listed still works |
| Term | A row in `id/terms.csv`, its encoding in `id/SPEC.md`, and valid and rejected vectors |

Display hints and checkout metadata that no contract reads never need a new scheme.
