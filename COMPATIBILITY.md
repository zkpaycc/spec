# zkpay v2 Compatibility and Deprecation Policy

Nothing zkpay adds may break an already-issued payment ID, link, SDK integration, or webhook consumer (`D-05`, `D-108`). Once a payment ID is emitted, it acts as a permanent, permissionless payment channel for as long as its underlying blockchain runs (`D-118`).

## Scope: Clean-Slate v2

zkpay v1 (including `eip155/0`, v1 URL formats, v1 API paths, and v1 SDK 0.1.x/0.2.x) is shut down and permanently retired (`D-133`, `D-146`, `D-168`). zkpay v2 begins at payment ID format `0x02` and API `/v2` with zero v1 decoder, route, or contract compatibility shims.

---

## Versioning Axes

Every independently evolving layer of zkpay v2 sits on one of nine explicit axes:

| Axis | Where it lives | May change (additive) | May NEVER change | What an older reader does on encountering a newer value |
| --- | --- | --- | --- | --- |
| **1. Format** | Payload byte `0` (`0x02`) | Introduce a new format version byte (`0x03`, ...) if binary framing itself must change | Byte layout, canonical rules (`P1`..`P13`), and text rules (`T1`..`T7`) of any published format | Decoders retain every published format forever; an older decoder encountering an unknown format byte refuses with `ID_FORMAT` (`P2`) |
| **2. Family** | Payload byte `1` (`id/families.csv`) | Append new family codes (`0x01`..`0xfe` or escaped `0xff <u16>`), update `status`, finalize `draft`/`none` `network_ref` | Renumber, delete, or reuse any published code or name; mutate sentinel rows `0x00`/`0xff` | Still decodes payload fields and computes the identical `digest` and `paymentRef`; names the family if in `FAMILIES`; throws `UnsupportedFamilyError` instead of deriving an address |
| **3. Scheme** | Payload byte `2` (`schemes/<family>-<n>.json`) | Deploy a new scheme number (`2`, `3`, ...) when contract code, derivation, sweep ABI, fee math, treasury, or VM target changes | Frozen scheme record hashes, salts, anchor bytes, derivation formula, or sweep ABI | Same as unknown family (`UnsupportedSchemeError`); a known scheme whose anchor check fails throws `UnsupportedAnchorError` and never renders an address |
| **4. Terms** | Payload TLV tags (`id/terms.csv`) | Append optional tags (`0x04`..`0x7f`) or must-understand tags (`0x80`..`0xff`) | Core tags `0x01`..`0x03` (closed); any published tag number, range, or value encoding | Unknown optional tags (`0x04`..`0x7f`) are preserved byte-for-byte and ignored (`payable: true`); unknown must-understand tags (`0x80`..`0xff`) set `payable: false` and block payer instructions |
| **5. Network** | Registry `networks/` + `scheme-deployments/` | Add a new chain row inside an existing family (zero ID format or adapter changes needed for EVM/SVM) | Existing `caip2` <-> `networkRef` mapping for a live network | Older builds without the new registry snapshot keep working for all previously known networks; EVM/offline derivation still works with the new ID's `networkRef` |
| **6. HTTP API** | `/v2/...` (`apps/api/openapi.json`) | Add endpoints, optional request properties, response fields, or new open-enum string values | Remove or retype fields, narrow accepted inputs, or remove documented `x-known-values` without a major path bump (`/v3`) | Clients ignore unknown JSON fields and tolerate unknown open-enum strings (`D-99`); planned removals carry `Deprecation` and `Sunset` headers with at least 90 days notice |
| **7. Webhook Envelope** | Per-endpoint pinned version (`webhooks.md`) | Add optional fields or new event types (`open type list`) | Remove or retype fields inside a pinned envelope version; break EIP-712 signing domain | Endpoints stay pinned to their registered envelope version until the merchant explicitly opts in; consumers ignore unknown event types and unknown fields (`D-103`) |
| **8. SDK Packages** | npm SemVer per `@zkpay/*` package | SemVer minor/patch additions; new optional adapters or subpaths | Remove any previously shipped frozen scheme from a family adapter; accept JS `number` for atomic amounts | Existing integrations continue compiling and deriving identical deposit addresses across every minor/patch release; adapters keep every frozen scheme forever |
| **9. Registry Snapshot** | `registry-v*` tag + RFC 8785 JCS `snapshot.json` & `SNAPSHOT_SHA256` | Publish additive snapshots with new networks, assets, deployments, or rotated signers (patch release on `@zkpay/registry`) | Mutate a published tag's `snapshot.json` bytes or hash | Consumers pin an exact `@zkpay/registry` version and `registry.sha256`; older pinned builds remain self-consistent and offline-verifiable (`D-97`) |

---

## API v2 and Webhook Additive Rules

1. **No breaking changes inside `/v2`**: CI compares `apps/api/openapi.json` against the previous release tag (`openapi-compat`) and fails on any removed path, operation, webhook, property, changed property type, or removed `x-known-values` entry (`D-99`).
2. **Open string enums everywhere**: Statuses, families, asset standards, finality kinds, error sub-reasons, and webhook event types are open strings, never closed enums that break deserializers on additive releases (`D-170`).
3. **Deprecation & Sunset**: Any deprecated route or field emits standard `Deprecation` (RFC 9745) and `Sunset` (RFC 8594) HTTP response headers with a minimum **90-day** notice window before a new major version removes it.

---

## Scheme and Network Lifecycle

Each `(network, scheme)` deployment moves strictly forward through four lifecycle states:

```text
planned -> active -> issuance-closed -> recovery-only
```

- **`planned`**: Recorded in `registry/data/` before deployment; `TBD-<task id>` placeholders are allowed only here. Nothing issues payments against a `planned` deployment.
- **`active`**: Contract code is frozen, deployed, verified on-chain (checked by `SDK-17` before any stable `registry-v*` release), and open for new payment ID issuance.
- **`issuance-closed`**: Triggered when superseded by a newer scheme, a treasury key is retired, or a network is being sunset. New issuance stops; existing IDs remain permanently payable (`D-118`, `D-147`) and normal fee-covering bot sweeps continue while the chain remains enabled.
- **`recovery-only`**: Triggered when a chain halts or zkpay offboards the network internally. Hosted operations stop; any holder of an ID can still permissionlessly sweep or recover funds using `zkpay-recover` or direct contract calls for as long as the chain runs.
- **No chain-sunset commitment or subsidy sweeps**: When a chain sunsets or loses economic viability, zkpay closes issuance and offboards the network internally without committing to a merchant sunset window or subsidizing unprofitable sweeps (`D-161`).

Changes that no on-chain contract reads (such as UI display hints or new checkout metadata) **never** bump the scheme byte — use an optional or must-understand TLV term or a new format byte instead.

---

## Admission Checklist for New Additions

Before enabling any new protocol entity in production:

- **New chain family**: Assign family code in `id/families.csv` (`ID-01`), specify `F-<family>-1..4` rules in `id/SPEC.md`, add format vectors (`ID-06`), publish immutable scheme record & deterministic artifacts (`CON-01`, `CON-04`), ship `@zkpay/family-<x>` passing `@zkpay/core/testing` conformance (`SDK-02`) and deposit golden vectors (`TEST-03`), add registry entries (`ARCH-03` / `ARCH-06` / `ARCH-07`), and add a recovery runbook section (`recovery/`).
- **New scheme inside an existing family**: Freeze `schemes/<family>-<n>.json`, commit reproducible artifacts, record their SHA-256 checksums and the release commit in that record, add deposit vectors (`TEST-03`), implement the scheme inside `@zkpay/family-<x>` while keeping all previous frozen schemes intact, and record `scheme-deployments/` entries.
- **New network inside an existing family**: Run `registry/scripts/probe-network.ts` (read-only), commit `registry/data/networks/`, `registry/data/assets/`, `registry/data/public-rpcs.json`, and `registry/probes/` output (`ARCH-03`), verify `pnpm registry:validate`, and tag a new `registry-v*` snapshot.
- **New official asset**: Add `registry/data/assets/` entry verified on-chain (contract/mint, decimals, sweep threshold per `D-140`). Note that custom tokens are always 100% permissionless at the protocol layer without registry listing (`D-174`).
- **New term tag**: Append to `id/terms.csv` in `0x04..0x7f` (optional) or `0x80..0xff` (must-understand), specify value encoding in `id/SPEC.md`, and add valid + reject vectors (`ID-06`).

---

## How to Propose a Change

- **Additive change** (new optional term, new network, new asset, new API field, new webhook event): open a PR in `zkpaycc/spec` (and `apps/api` if API-facing) passing all schema, immutability, vector-coverage, and OpenAPI compatibility checks.
- **Incompatible or breaking change**: never mutate an existing format byte, scheme byte, family code, or term tag in place. Propose either:
  1. A **new scheme number** (`<family>/<n+1>`) if on-chain contract derivation, fee math, or sweep behavior changes, or
  2. A **new format byte** (`0x03`, ...) if binary payload framing or canonical rules must change, or
  3. A **new API major path** (`/v3`) / **new webhook envelope version** for HTTP/webhook contract changes.
