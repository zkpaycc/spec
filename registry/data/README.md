# Registry data

Canonical data for every `eip155`, `solana` and `sui` network zkpay lists, mainnets and testnets. The shapes are in [`../schema/`](../schema/README.md).

- `networks/`: chain identity, finality policy, capability flags, fee model, sweep cost inputs and explorers.
- `assets/`: native coins plus USDC and USDT where issued, with decimals and sweep thresholds.
- `scheme-deployments/`: the anchor and treasury of each scheme on each network, and its status.
- `webhook-signers.json`: public webhook signing addresses.
- `public-rpcs.json`: keyless fallback RPC URLs, left out of the snapshot hash.

A change here reaches consumers only through a signed `registry-v*` tag, which builds the snapshot.

The EVM fees, sweep gas, cost inputs, sweep thresholds and the EIP-7708 and EIP-8037 flags are written by `pnpm registry:sync-evm-gas` from [`../probes/evm-08-sweep-gas.json`](../probes/evm-08-sweep-gas.json), and `pnpm test` fails if they differ.
