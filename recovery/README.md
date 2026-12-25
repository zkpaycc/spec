# Offline Recovery Runbook

Every zkpay v2 payment ID (`zkpay1...`) is self-contained. Even if every zkpay server, website, and operator key disappears permanently, anyone holding the payment ID can verify the contract, derive the deposit address, and sweep funds straight to the bound merchant destination.

## What You Need

1. **The payment ID** (`zkpay1...`).
2. **Any public RPC endpoint** for the target blockchain (no zkpay host or API key required).
3. **Any funded wallet** on that chain to pay transaction gas. No special permissions exist on any zkpay contract; any account can trigger a sweep and funds can only leave to the destination encoded in the ID (and the fixed 50 bps protocol fee to the scheme treasury).

## Choosing a Recovery Path (Easiest First)

1. **Browser Forward Tool (no install)**: Open the static Explorer mirror (from GitHub Releases or IPFS), paste the payment ID into `/x/<id>`, connect a wallet, verify the anchor check passes, and click **Forward**.
2. **`zkpay-recover` CLI (one command)**: Run `npx zkpay-recover` (version 2.1.1 or later) or a signed standalone binary from GitHub Releases against any public RPC.
3. **Block Explorer Write Tab (EVM)**: Paste the decoded `destination`, `digest`, and asset array into the verified factory contract's `sweep` function on Sourcify / Etherscan / Basescan / BscScan.
4. **Zero-zkpay Developer Path**: Decode with [`decode.mjs`](decode.mjs) (plain Node.js >= 26, zero dependencies) and submit directly with the chain's own tools. The guides have ready commands for `cast` and `sui`. For Solana, [`solana.md`](solana.md) describes the instructions, and you build the transaction yourself.

## Step 1: Decode Any Payment ID

```sh
node recovery/decode.mjs "<zkpay1...>"
```

Check the `Scheme:` line (`eip155/1`, `solana/1`, `sui/1`) and follow that family's guide below.

## Where Canonical Contract Bytes Live

Scheme records, with their artifact hashes and, once frozen, IPFS pins, are in [`schemes/`](../schemes/).

## Family Guides

- **EVM (`eip155/1` - Ethereum, Base, BNB Smart Chain, and EVM testnets)**: [`eip155.md`](eip155.md)
- **Solana (`solana/1` - Mainnet-beta, Devnet)**: [`solana.md`](solana.md)
- **Sui (`sui/1` - Mainnet, Testnet)**: [`sui.md`](sui.md)
