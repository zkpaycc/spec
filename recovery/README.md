# Recovery without zkpay

A payment id (`zkpay1...`) holds everything needed to find the money sent to it and move it. If every zkpay server, website and key were gone, anyone with the id could still check the contract, derive the deposit address and sweep it. The contract can only pay the merchant's address in the id, less zkpay's 0.5% fee.

## What you need

- The payment id.
- A public RPC URL of the chain. No zkpay server and no API key is involved.
- Any funded wallet on that chain, to pay the network fee. The contracts let every account sweep.

## Ways to sweep, easiest first

1. In a browser: open `https://pay.zkpay.cc/x/<id>`, connect a wallet, wait until the contract check passes and click "Forward". If that site is gone, build the same page from [`zkpaycc/web`](https://github.com/zkpaycc/web) with `pnpm --filter @zkpay/pay build:mirror` and open it as a file. It needs no zkpay server.
2. With one command: run `npx zkpay-recover@latest` against any public RPC. It has the contract data built in, checks that the RPC serves the right network before it signs, and counts an asset as swept only when the contract recorded it. Versions before 2.3.0 skip both checks, so with one of those, look at the transaction yourself.
3. On a block explorer, for EVM chains: call `sweep` on the factory's page with the decoded `destination` and `digest` and a list of assets.
4. By hand: decode the id with [`decode.mjs`](decode.mjs), which needs Node.js 26 and no packages, and send the transaction with the chain's own tools. The guides have ready commands for `cast` and `sui`, and a script for Sui coin objects, which needs the packages of this repo. For Solana, [`solana.md`](solana.md) describes the instructions, and you build the transaction yourself.

## Start here

Run this in a checkout of this repo:

```sh
node recovery/decode.mjs "<zkpay1...>"
```

The `Scheme:` line says which guide to follow:

| Scheme | Networks | Guide |
| --- | --- | --- |
| `eip155/1` | Ethereum, Base, BNB Smart Chain and their testnets | [`eip155.md`](eip155.md) |
| `solana/1` | Solana mainnet and devnet | [`solana.md`](solana.md) |
| `sui/1` | Sui mainnet and testnet | [`sui.md`](sui.md) |

The guides compare the chain with the hashes in [`schemes/`](../schemes/) and read the contract code from the chain, so they need no other file.

## A sweep that moves nothing

A sweep can succeed and still leave an asset where it is, for example because the merchant's address or the token refuses the transfer. So read what the contract recorded, not only the status:

- `Swept`, or `zkpay.swept` in a Solana log: the asset was forwarded.
- `PayoutDeferred`, or `zkpay.deferred` in a Solana log: all of it is still in the deposit, and no fee was taken.
- Neither: nothing moved.

`zkpay-recover` 2.3.0 and later lists an asset that was not forwarded under `unconfirmed`, with the reason, and exits with code 6.
