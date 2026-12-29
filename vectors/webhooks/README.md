# Webhook signatures

`conformance.json` holds signed deliveries that a receiver must accept or refuse, with the expected signer or error. [`schema.json`](schema.json) describes it. JavaScript receivers can call `verifyWebhook` from `@zkpay/sdk`.

## Signature

Every delivery is signed as EIP-712 typed data:

- Domain: `{ name: "zkpay-webhook", version: "1" }`, with no `chainId` and no `verifyingContract`.
- Domain separator: `0xbf227c9881f9d52bc197962a733e1795629da224771d47d03ff76c1dda29bd98`.
- Struct: `Webhook(string id,uint64 timestamp,bytes32 bodyHash)`, type hash `0xf1fdc98c6f62a8b986f32c48eb79d1f46456119dbb3c094d15b1114996334d36`.
- `bodyHash` is the Keccak-256 of the raw body bytes, not SHA3-256.
- Header: `webhook-signature: eip712v1,<signer address>,<0x and 65 bytes r, s, v>`. During a key rotation it holds several signatures separated by spaces. A high `s` is refused.

## What a receiver must do

Verify the delivery:

- [ ] Hash the raw request body. Never parse and serialize it first.
- [ ] Accept only the signers in [`config.json`](../../registry/data/config.json) (`webhookSigners`), pinned in your build. Never fetch them at runtime.
- [ ] Refuse a timestamp more than 300 seconds from now.

Match it to a payment you created:

- [ ] Find your record by the `data.payment.id` that your own create call returned, never by `metadata`, `ref` or `digest` alone. Answer an unknown id with `400` and store nothing.
- [ ] Compare `network`, `asset` and `amount` with your record. Amounts are in the asset's smallest unit.
- [ ] Accept `destination.*` and `webhook.ping` only when `data.merchant_id` is yours.
- [ ] Fulfil on `payment.confirmed`, never on `payment.seen`.

Handle repeats and changes:

- [ ] Keep `webhook-id` under a unique constraint, so a repeated or concurrent delivery stores one row and still gets `2xx`.
- [ ] When you copy the payment's status, ignore one whose `payment.sequence` is lower than the last you applied. Never skip a `payment.confirmed` for that reason: a repeated one can arrive after `payment.forwarded`.
- [ ] Ignore unknown events and fields, and answer `2xx`.
- [ ] Answer `2xx` only after your transaction commits.
