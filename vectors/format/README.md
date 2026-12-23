# Format golden vectors

Payment id format vectors for [`id/SPEC.md`](../../id/SPEC.md): valid ids, rejected payloads and text, mistypes, payment refs, marked groups and the HMAC nonce.

The JSON files and `SHA256SUMS` are generated. Change [`generate.ts`](generate.ts), run `pnpm gen:format` and commit the result. CI fails if they differ.
