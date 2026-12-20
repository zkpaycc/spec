# Shared Fee and Leg Conformance Vectors (`CON-02`)

This directory holds the shared 0.5% (`50` bps, `ceil`) fee arithmetic vectors and cross-family leg-ordering conformance scenarios that every zkpay v2 contract suite must pass.

## Files

- `ceil.json`: `614` rows (`14` conformance table rows across `u64`, `u128`, and `u256` boundaries plus `200` deterministically seeded random rows per bit width from seed `zkpay-con-02-fee-ceil-v1`). Every integer is encoded as a canonical unsigned decimal string alongside its `bits` width (`64`, `128`, or `256`).
- `legs.json`: `7` leg-ordering and failure scenarios (`rebasing-shortfall`, `fee-on-transfer`, `merchant-refused`, `fee-refused`, `two-assets-one-reverting`, `zero-merchant`, `base-zero`) with one expected outcome per applicable `<family>.<asset>` tag.
- `legs.schema.json`: JSON Schema 2020-12 enforcing the allowed 12 tags, exact 1-to-1 correspondence between `applies_to` and `expected` keys, decimal string amounts, and valid `fee_to` values (`treasury`, `destination`, or `deposit`).
- `reference.ts`: Overflow-safe TypeScript (`bigint`) reference implementation comparing the multiply-free form `base / 200 + (base % 200 === 0 ? 0 : 1)` against exact `ceil(base * 50 / 10000)` on every row of `ceil.json` and validating `legs.json` against `legs.schema.json`.

## How family test suites consume the vectors

The `contracts` repository vendors `ceil.json` and `legs.json` into `contracts/spec-vectors/fee/` together with `contracts/spec-vectors/PIN` (recording the pinned `spec` commit SHA and the SHA-256 of each vendored file). `contracts` CI re-fetches both files from `zkpaycc/spec` at that pinned commit and fails on any byte or hash difference.

Load the vendored files directly from `contracts/spec-vectors/fee/` (so reproducible contract build containers need zero network access to `spec`). Each family runs the subset that matches its VM integer width and asset kinds:

| Family | `ceil.json` rows | `legs.json` tags | Contract task |
| --- | --- | --- | --- |
| `eip155`, `tron` | all (`bits` 64, 128, 256) | `eip155.native`, `eip155.erc20`, `tron.native`, `tron.trc10`, `tron.trc20` | `EVM-04` (shared core), `TRON-02` (`tron.trc10`) |
| `solana` | `bits == 64` | `solana.native`, `solana.token` | `SOL-02` (native), `SOL-03` (token) |
| `tvm` | all (`bits` 64, 128, 256) | `tvm.native`, `tvm.jetton` | `TON-02` (native), `TON-03` (jetton) |
| `sui` | `bits == 64` | `sui.coin` | `SUI-02` (generated Move test) |
| `near` | `bits` 64 and 128 | `near.native`, `near.nep141` | `NEAR-02` |

## Required assertions

### `ceil.json`

For every row matching the family's `bits` filter:

1. Parse `base`, `fee`, and `merchant` into the contract's native unsigned integer type.
2. Call the contract's actual fee function (the same function executed during sweeps, using the multiply-free form or Tolk's 513-bit `mulDivCeil`).
3. Assert `computed_fee == fee` and `base - computed_fee == merchant`.

### `legs.json`

For every scenario whose `applies_to` includes a tag owned by the family, map the scenario to a named test in `contracts/<family>/INVARIANTS.md` and assert all five fields of `expected[tag]`:

1. `merchant_received`: exact decimal atomic units received by the destination. (For `tvm.native`, this is the on-chain outgoing message value after subtracting the empty-body message forward fee from basechain config param 25; TON tests compute the exact forward fee from `getMsgForwardPrices(BASECHAIN)` on their test config.)
2. `treasury_received`: exact decimal atomic units received by the treasury.
3. `deposit_left`: exact decimal atomic units remaining sweepable in the deposit (above any family storage reserve such as TON `NATIVE_RESERVE` or NEAR storage stake).
4. `event`: exact event or log tag emitted by the contract (`"Swept"`, `"PayoutDeferred"`, `"zkpay.swept"`, `"zkpay.deferred"`, `"swept"`, `"payout_deferred"`), or `null` when nothing is emitted (e.g. `zero-merchant`, `base-zero`, or families that abort/bounce without a contract log).
5. `fee_to`: where the fee share went (`"treasury"`, `"destination"`, or `"deposit"`).

## Verification commands

```bash
pnpm check:fee-vectors
pnpm test
```
