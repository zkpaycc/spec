# Deposit Golden Vectors (`fileVersion: 1`, Frozen)

Golden vectors pinning the `anchorCheck` result, derived `deposit` address, `extras`, replayable `chainRead` fixtures (for per-network families), and live on-chain `provedBy` payment and sweep transactions for every deployed zkpay scheme.

## File Naming

One file per scheme and network:

```
vectors/deposit/<family>-<scheme>/<caip2_with_underscores>.json
```

Examples:
- `eip155-1/eip155_11155111.json` (Sepolia — `eip155/1` primary full set)
- `eip155-1/eip155_84532.json` (Base Sepolia — short set)
- `eip155-1/eip155_97.json` (BNB Testnet — short set)
- `solana-1/solana_EtWTRABZaYq6iMfeYKouRu166VU2xqa1.json` (Solana Devnet — `solana/1` primary full set)
- `sui-1/sui_testnet.json` (Sui Testnet — `sui/1` primary full set)

## Required Cases Per Scheme

Every positive case requires three-way agreement before emission:
1. On-chain anchor view / simulation
2. Independent reference derivation in `vectors/deposit/reference/` (zero `@zkpay/*` or chain SDK imports)
3. Real on-chain `payment` and `sweep` transactions recorded in `provedBy`

Nonces are deterministic: first 16 bytes of `sha256("zkpay/deposit-vector/" + scheme + "/" + network + "/" + name)`.

- **Primary file per scheme**: native asset with no terms; each modelled token standard with an amount; every core term (`asset` + `amount` + `quote_expiry`); family destination edge case (e.g., 4 leading zero bytes on EVM, leading-zero / object-ID destination on Sui); and a negative anchor case matching the expected `AnchorFailure`.
- **Every additional network file**: short set (native, token, negative anchor).
- **Future families (`tvm/1`, `near/1`, `tron/1`)**: add a reference derivation in `vectors/deposit/reference/` and a family driver under `tools/deposit-drivers/` implementing `DepositVectorFamilyDriver` without modifying the schema (`fileVersion: 1`) or generator orchestrator.

## Commands

```sh
# Schema + reference-derivation validation (runs on every PR, zero RPC required)
pnpm deposit:validate

# Live RPC proof + chainRead verification (runs on deposit-vector PRs & weekly schedule)
DEPOSIT_VECTORS_RPC_URLS='{"eip155:11155111":"..."}' pnpm deposit:verify-proofs

# Regenerate vectors for one scheme+network (spends testnet gas, manual / workflow_dispatch only)
pnpm gen:deposit -- --scheme eip155/1 --network eip155:11155111

# Run the Sui driver against a local network with throwaway keys (skipped unless both variables are set)
SUI_BIN=/path/to/sui CONTRACTS_DIR=../contracts pnpm exec vitest run tools/deposit-drivers/sui.localnet.test.ts
```

For Sui, `DEPOSIT_VECTORS_RPC_URLS` must name a gRPC full node when generating and a GraphQL endpoint when verifying. The driver also reads the transaction that published the package from the Sui GraphQL URL in `registry/data/public-rpcs.json`, because full nodes prune transactions after about two weeks. Before it spends anything, the Sui driver refuses a Registry whose treasury is not the one in `schemes/sui-1.json`, and a package whose publish transaction does not prove it immutable.

After a redeploy, record the new deployment in `schemes/*.json` and `registry/data/scheme-deployments/*.json`, then regenerate each network that changed. `pnpm registry:validate` fails when the two records differ, and `pnpm deposit:validate` fails while a vector file still has the old anchor.
