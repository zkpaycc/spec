# Offline Recovery Runbook

Every zkpay v2 payment ID (`zkpay1...`) is self-contained. Even if every zkpay server, website, and operator key disappears permanently, anyone holding the payment ID can verify the contract, derive the deposit address, and sweep funds straight to the bound merchant destination.

## What You Need

1. **The payment ID** (`zkpay1...`).
2. **Any public RPC endpoint** for the target blockchain (no zkpay host or API key required).
3. **Any funded wallet** on that chain to pay transaction gas. No special permissions exist on any zkpay contract; any account can trigger a sweep and funds can only leave to the destination encoded in the ID (and the fixed 50 bps protocol fee to the scheme treasury).

## Choosing a Recovery Path (Easiest First)

1. **Browser Forward Tool (no install)**: Open `https://pay.zkpay.cc/x/<id>`, connect a wallet, wait until the contract check passes, and click **Forward**. If that site is gone, build the same page from [`zkpaycc/web`](https://github.com/zkpaycc/web) with `pnpm --filter @zkpay/pay build:mirror` and open it as a file. The page itself needs no zkpay server.
2. **`zkpay-recover` CLI (one command)**: Run `npx zkpay-recover@latest` against any public RPC. It carries the contract data. From version 2.3.0 on, it checks the RPC's network before it signs, and counts an asset as swept only when the contract recorded it. With an older one, look at the transaction yourself.
3. **Block Explorer Write Tab (EVM)**: Paste the decoded `destination`, `digest`, and asset array into the verified factory contract's `sweep` function on Sourcify / Etherscan / Basescan / BscScan.
4. **Zero-zkpay Developer Path**: Decode with [`decode.mjs`](decode.mjs) (plain Node.js >= 26, zero dependencies) and submit directly with the chain's own tools. The guides have ready commands for `cast` and `sui`. For Solana, [`solana.md`](solana.md) describes the instructions, and you build the transaction yourself.

## Step 1: Decode Any Payment ID

```sh
node recovery/decode.mjs "<zkpay1...>"
```

Check the `Scheme:` line (`eip155/1`, `solana/1`, `sui/1`) and follow that family's guide below.

## A Sweep That Moves Nothing

A sweep transaction can succeed and still leave an asset where it is, because the merchant's address or the token refuses the transfer. Read the event, not only the status: `Swept` means that the asset was forwarded, `PayoutDeferred` that all of it stayed in the deposit and no fee was taken. From version 2.3.0 on, `zkpay-recover` lists such an asset under `unconfirmed` with the reason `payout-deferred` and exits with code 6.

## Where the Contract Data Comes From

The scheme records in [`schemes/`](../schemes/) hold every hash that the guides compare with. The guides take the contract code itself from the chain, so they need no other file.

## Family Guides

- **EVM (`eip155/1` - Ethereum, Base, BNB Smart Chain, and EVM testnets)**: [`eip155.md`](eip155.md)
- **Solana (`solana/1` - Mainnet-beta, Devnet)**: [`solana.md`](solana.md)
- **Sui (`sui/1` - Mainnet, Testnet)**: [`sui.md`](sui.md)
