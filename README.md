# zkpay spec

zkpay is software for taking crypto payments. Your customer pays a contract that can only pay you, and zkpay never holds or controls the money.

These are its public rules and data. Everything a third party needs to decode a payment id, derive its deposit address, verify the contracts and recover the money without zkpay is here.

| Folder | Holds |
| --- | --- |
| [`id/`](id/SPEC.md) | The payment id format, and the append-only tables of family codes and term tags |
| [`schemes/`](schemes/README.md) | One record per contract scheme: address derivation, fee, build, artifact hashes, deployments |
| [`registry/`](registry/README.md) | Networks, assets, deployments per network, webhook signers and public RPC URLs, with their JSON Schemas |
| [`vectors/`](vectors/README.md) | Test vectors for ids, deposit addresses and webhook signatures |
| [`recovery/`](recovery/README.md) | How to recover funds with no zkpay service, and an id decoder with no dependencies |
| `tools/` | The code that checks and generates the files above |

[COMPATIBILITY.md](COMPATIBILITY.md) says what may change and what never does.

## Use it

- JavaScript and TypeScript: `@zkpay/sdk` implements the format, and `@zkpay/registry` ships the registry data.
- Any other language: implement [`id/SPEC.md`](id/SPEC.md) and run the [vectors](vectors/README.md) against it.

## Change it

Needs Node.js 26 and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
```

`pnpm test` validates all the data. CI also compares a change with its base commit, so a published id code or a frozen scheme record cannot be edited.

## License

Apache License 2.0, see [LICENSE](LICENSE).
