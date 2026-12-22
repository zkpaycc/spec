# Webhook Receiver Conformance Kit (`WH-06`)

This directory contains the language-agnostic EIP-712 webhook conformance vectors generated directly from `@app/signing` (`SigningService.signWebhook`), the receiver verification checklist, and CI-tested TypeScript and Python reference receivers.

## Files

- `conformance.json` (`fileVersion: 1`): 13 signed test vectors covering valid deliveries, key rotation, unknown future signature schemes, tampered bodies, pretty-printed and integer-key re-serialization, stale past/future timestamps, wrong signers, missing headers, `webhook-id` mismatches, and malleable high-`s` signatures.
- `schema.json`: JSON Schema 2020-12 schema for `conformance.json`.
- `samples/typescript/`: Strict TypeScript verifier and idempotent order receiver tested in Vitest.
- `samples/python/`: Zero-dependency Python 3 verifier and thread-safe idempotent order receiver tested with `unittest`.

## Signing Specification

Every delivery attempt is signed with EIP-712 typed data:

- Domain: `{ name: "zkpay-webhook", version: "1" }` (no `chainId`, no `verifyingContract`)
- `DOMAIN_SEPARATOR`: `0xbf227c9881f9d52bc197962a733e1795629da224771d47d03ff76c1dda29bd98`
- `WEBHOOK_TYPEHASH`: `0xf1fdc98c6f62a8b986f32c48eb79d1f46456119dbb3c094d15b1114996334d36`
- Struct: `Webhook(string id,uint64 timestamp,bytes32 bodyHash)` where `bodyHash = keccak256(rawBodyBytes)` (Keccak-256, not NIST SHA3-256).
- Header format: `webhook-signature: eip712v1,<eip55Signer>,<0x-65-byte-rsv>` (space-separated list during rotation; strict low-`s` required).

## Receiver Checklist

Every production webhook receiver must satisfy all 13 checks:

- [ ] Read the exact raw request body bytes and hash those — never re-serialize a parsed JSON object.
- [ ] Pin trusted operator signer addresses from `@zkpay/sdk` (`@zkpay/registry`) or static config; never fetch signers at runtime.
- [ ] Reject timestamps more than 300 seconds from current time (`|now - timestamp| > 300`).
- [ ] Ignore unknown event types and unknown JSON fields and return `2xx`.
- [ ] Look up the merchant order by `data.payment.id` returned by your own create/mint call — never by `metadata`, `ref`, or `digest` alone.
- [ ] Return HTTP `400` and store nothing for an unknown `data.payment.id`.
- [ ] Compare `network`, `asset`, and `amount` with your own order before fulfilling.
- [ ] Deduplicate `webhook-id` with a unique constraint; duplicate deliveries are a no-op returning `2xx`.
- [ ] Ignore payment state updates carrying a strictly lower `payment.sequence` than already applied.
- [ ] Accept `destination.*` and `webhook.ping` events only when `data.merchant_id` equals your configured merchant ID.
- [ ] Send `2xx` only after your database transaction commits.
- [ ] Ensure concurrent duplicate deliveries of the same event produce exactly one stored row.
- [ ] Never fulfill an order on `payment.seen` (wait for `payment.confirmed`).

## Running Samples Locally

```sh
pnpm test
python3 -m unittest discover -s vectors/webhooks/samples/python -v
```
