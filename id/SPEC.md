# zkpay Payment ID Specification (Format `0x02`)

Status: Normative (`id-v1.0.0`, format `0x02`).

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 [RFC 2119] [RFC 8174] when, and only when, they appear in all capitals, as shown here.

This specification defines the binary payload layout, canonical encoding rules, family and term registries, digest and payment reference derivation, and bech32m text encoding for zkpay v2 payment IDs (format `0x02`). Format `0x02` is the sole format defined and decoded by zkpay v2.

Related documents outside this specification:

- TypeScript types (`IdFields`, `DecodedId`, `IdError`, `ParseResult`) live in `@zkpay/core` (`ts-sdk/packages/core`).
- Later-family encoding drafts (`aptos`, `starknet`, `stellar`, `cosmwasm`) live in the experimental scheme drafts under `schemes/`.
- CAIP-2, CAIP-10, and CAIP-19 mappings live in the registry documentation under `registry/`.
- Design rationale and background notes live in the docs repository (`03-payment-id.md`).

Stability rule: Rule IDs (`P1` to `P13`, `F-<family>-<n>`, `T1` to `T7`), family codes (`id/families.csv`), and term tags (`id/terms.csv`) MUST NEVER be renumbered or reused once assigned. Published byte rules MUST NEVER change; only backwards-compatible additions are permitted (see `id/CHANGELOG.md`).

---

## 1. Payload layout, format `0x02`

A payment ID payload is a sequence of bytes with the following layout:

```text
off  size  field
0    1     format        0x02
1    1     family        zkpay family code (0xff = two-byte escape, see Section 1.3)
2    1     scheme        contract generation within the family, 0x01..0xff
3    L+n   network ref   length prefix, then n bytes (family-defined)
     L+n   anchor        length prefix, then n bytes (scheme-defined)
     L+n   destination   length prefix, then n bytes (scheme-defined)
     16    nonce         exactly 16 bytes, no length prefix
     ...   terms         zero or more (tag u8, length prefix, value) records to EOF
```

Offsets after the `scheme` byte depend on the variable field lengths (and shift by +2 bytes when `family` uses the `0xff` escape). Every decoder MUST be able to split `network ref`, `anchor`, `destination`, `nonce`, and `terms` and compute the `digest` even when it does not recognize the `family` code or `scheme` byte.

A valid payload MUST be at most 512 bytes in total length (`P1`, `ID_TOO_LONG`). Byte 0 MUST be `0x02` (`P2`, `ID_FORMAT`).

### 1.1 Integers

Unless a field is explicitly defined as fixed-width binary data, every integer in this specification MUST be encoded as an unsigned big-endian byte string in minimal form:

- Leading `0x00` bytes MUST NOT appear.
- Zero is represented as the empty byte string (`0` bytes).
- Every integer field defined in format `0x02` (EVM/TRON chain IDs, TRC-10 token IDs, `amount`, `quote_expiry`) is also non-zero, and therefore MUST be at least 1 byte long with a non-zero first byte.

Fixed-width binary values defined by a family (such as the 4-byte TON global ID, 32-byte Solana genesis hash, 4-byte Sui chain identifier, or fixed-width addresses) are NOT minimal integers and MUST retain their exact byte width, including leading `0x00` bytes.

### 1.2 Lengths

Every length prefix `L` in the payload (for `network ref`, `anchor`, `destination`, and each term value) MUST follow this encoding:

- For lengths `0` through `254` (`0x00`..`0xfe`): a single byte equal to the length.
- For lengths `255` through `65535`: the escape byte `0xff` followed by a 2-byte big-endian unsigned integer (`u16`). A length of `255` MUST use the 3-byte form `ff 00 ff`.
- The 3-byte form (`0xff` followed by `u16`) MUST NOT be used for any length below `255` (`P5`, `ID_LENGTH`).

### 1.3 Family codes

Family codes are registered in `id/families.csv`, which is append-only. Codes MUST NEVER be reused.

- Code `0x00` is reserved and MUST be rejected in every payload (`P3`, `ID_FAMILY`).
- Codes `0x01` through `0xfe` are encoded as a single byte.
- Code `0xff` is the escape prefix: it MUST be followed immediately by a 2-byte big-endian unsigned integer (`u16`) whose numeric value is `0x0100` or greater (`P3`, `ID_FAMILY`), after which the `scheme` byte follows. An escaped value below `0x0100` MUST be rejected (`P3`, `ID_FAMILY`).

The initial registered family codes are:

| Code | Family | Status | Network ref encoding |
| --- | --- | --- | --- |
| `0x00` | `-` | `reserved` | `none` (invalid in every ID) |
| `0x01` | `eip155` | `launch` | `uint:1-32` |
| `0x02` | `tron` | `launch` | `uint:1-32` |
| `0x03` | `solana` | `launch` | `bytes:32` |
| `0x04` | `tvm` | `launch` | `int32` |
| `0x05` | `sui` | `launch` | `bytes:4` |
| `0x06` | `aptos` | `later` | `draft` |
| `0x07` | `starknet` | `later` | `draft` |
| `0x08` | `near` | `launch` | `ascii:1-32` |
| `0x09` | `stellar` | `experimental` | `draft` |
| `0x0a` | `cosmwasm` | `experimental` | `draft` |
| `0x0b` | `cardano` | `reserved` | `none` |
| `0x0c` | `algorand` | `reserved` | `none` |
| `0x0d` | `bip122` | `reserved` | `none` |
| `0xff` | `escape` | `escape` | `none` (followed by `u16` BE `>= 0x0100`) |

Status values in `id/families.csv` MUST be one of `launch`, `later`, `experimental`, `reserved`, or `escape`.

### 1.4 Scheme byte

The `scheme` byte identifies the on-chain contract generation within a family (written `<family>/<number>`, e.g. `eip155/1`).

- `scheme` MUST be in `0x01..0xff`. A `scheme` byte of `0x00` MUST be rejected (`P4`, `ID_SCHEME`).

### 1.5 Network ref

The `network ref` field identifies the target chain in the family's canonical binary representation.

- `network ref` MUST NOT be empty (`P7`, `ID_FIELD_EMPTY`).
- Once assigned for a family, the `network ref` encoding MUST NOT change.
- For known families (`status = launch` in `id/families.csv`), decoders MUST enforce the corresponding `F-<family>-1` rule (`P8`, `ID_NETWORK`).

### 1.6 Nonce

The `nonce` field immediately follows `destination`, has no length prefix, and MUST be exactly 16 bytes long (`P6`, `ID_TRUNCATED`). All 16-byte values are valid.

### 1.7 Terms

Zero or more TLV records follow the 16-byte `nonce` and MUST consume the payload to its exact end without trailing or truncated bytes (`P6`, `ID_TRUNCATED`). Each record has the layout:

```text
tag (1 byte u8) | len (Section 1.2) | value (len bytes)
```

- Every term `tag` MUST be non-zero (`0x01..0xff`), and term tags MUST appear in strictly ascending numeric order with no duplicates (`P11`, `ID_TERM_ORDER`).
- Decoders MUST accept unknown term tags (in both optional and must-understand ranges), preserve their exact bytes for re-encoding and digest calculation, and MUST NOT fail decoding due to an unknown tag.

---

## 2. Per-family field encodings

The `network ref` encoding is fixed per family. `anchor`, `destination`, and the `asset` term (`0x01`) encodings are fixed per `(family, scheme)`. A decoder that knows a family but does not know the `scheme` byte MUST validate `network ref` (`F-<family>-1`) and MUST split `anchor`, `destination`, and `terms` generically without applying scheme-specific rules.

For all six families with fixed encodings (`eip155`, `tron`, `solana`, `tvm`, `sui`, `near`), scheme `1` MUST use the following encodings:

| Family | Network ref (`F-*-1`) | Anchor (`F-*-2`) | Destination (`F-*-3`) | Asset term `0x01` (`F-*-4`) |
| --- | --- | --- | --- | --- |
| `eip155` | Minimal BE uint, 1..32 bytes (chain ID) | 20 B factory address | 20 B address, not all zero | 20 B ERC-20 contract address, not all zero |
| `tron` | Minimal BE uint, 1..32 bytes (chain ID) | 20 B factory address (VM form, no `0x41`) | 20 B address (VM form), not all zero | 20 B TRC-20 address (not all zero), OR `0x10` + minimal BE uint (1..8 bytes, TRC-10 ID) |
| `solana` | 32 B genesis hash | 32 B program ID | 32 B owner pubkey, not all zero | 1 B token program (`0x00` or `0x01`) + 32 B mint, mint not all zero |
| `tvm` | 4 B signed int32 BE global ID | 32 B forwarder code cell hash | 32 B basechain (workchain 0) account ID, not all zero; no bound memo | 32 B basechain jetton master account ID, not all zero |
| `sui` | 4 B chain identifier (first 4 bytes of genesis checkpoint digest) | 32 B Registry object ID | 32 B address, not all zero | Canonical UTF-8 Move coin type (not native SUI) |
| `near` | 1..32 B ASCII `[a-z0-9-]` network name | 32 B global contract code hash (SHA-256 of wasm) | 2..64 B UTF-8 NEAR account ID | 2..64 B UTF-8 NEP-141 account ID |

### 2.1 Known network refs

| Network | Family | Network ref bytes (hex) | Node confirmation method |
| --- | --- | --- | --- |
| Ethereum (`1`) | `eip155` | `01` | `eth_chainId` |
| Base (`8453`) | `eip155` | `2105` | `eth_chainId` |
| Arbitrum One (`42161`) | `eip155` | `a4b1` | `eth_chainId` |
| Sepolia (`11155111`) | `eip155` | `aa36a7` | `eth_chainId` |
| Base Sepolia (`84532`) | `eip155` | `014a34` | `eth_chainId` |
| BSC Testnet (`97`) | `eip155` | `61` | `eth_chainId` |
| Palm (`11297108109`) | `eip155` | `02a15c308d` | `eth_chainId` |
| TRON Mainnet (`728126428`) | `tron` | `2b6653dc` | `eth_chainId` on JSON-RPC |
| TRON Nile (`3448148188`) | `tron` | `cd8690dc` | `eth_chainId` on JSON-RPC |
| Solana Mainnet | `solana` | `45296998a6f8e2a784db5d9f95e18fc23f70441a1039446801089879b08c7ef0` | `getGenesisHash` |
| Solana Devnet | `solana` | `ce59db5080fc2c6d3bcf7ca90712d3c2e5e6c28f27f0dfbb9953bdb0894c03ab` | `getGenesisHash` |
| TON Mainnet (`-239`) | `tvm` | `ffffff11` | masterchain config param 19 |
| TON Testnet (`-3`) | `tvm` | `fffffffd` | masterchain config param 19 |
| Sui Mainnet | `sui` | `35834a8a` | GraphQL `chainIdentifier` |
| Sui Testnet | `sui` | `4c78adac` | GraphQL `chainIdentifier` |
| NEAR Mainnet | `near` | `6d61696e6e6574` (`"mainnet"`) | `status` RPC `chain_id` |
| NEAR Testnet | `near` | `746573746e6574` (`"testnet"`) | `status` RPC `chain_id` |

### 2.2 Per-family normative notes

- **`eip155`**:
  - `network ref` MUST be a minimal non-zero big-endian integer of 1 to 32 bytes (`F-eip155-1`).
  - `anchor` MUST be exactly 20 bytes (`F-eip155-2`).
  - `destination` MUST be exactly 20 bytes and MUST NOT be all `0x00` bytes (`F-eip155-3`).
  - `asset` (when present) MUST be exactly 20 bytes and MUST NOT be all `0x00` bytes (`F-eip155-4`). Native gas coin is represented by omitting term `0x01`.
- **`tron`**:
  - `network ref` MUST be a minimal non-zero big-endian integer of 1 to 32 bytes (`F-tron-1`).
  - `anchor` MUST be exactly 20 bytes in EVM/TVM form without the `0x41` prefix (`F-tron-2`).
  - `destination` MUST be exactly 20 bytes in VM form and MUST NOT be all `0x00` bytes (`F-tron-3`).
  - `asset` (when present) MUST be either: (a) exactly 20 bytes and not all `0x00` bytes (TRC-20 contract in VM form), or (b) 2 to 9 bytes where byte 0 is `0x10` followed by a minimal non-zero big-endian integer of 1 to 8 bytes (TRC-10 token ID). Any other length or prefix MUST be rejected (`F-tron-4`).
- **`solana`**:
  - `network ref` MUST be the full 32-byte genesis hash (`F-solana-1`). Other SVM chains sharing the Solana runtime and PDA derivation use family `0x03` with their own 32-byte genesis hash.
  - `anchor` MUST be the 32-byte program ID (`F-solana-2`).
  - `destination` MUST be the 32-byte owner wallet public key (never a token account or ATA) and MUST NOT be all `0x00` bytes (`11111111111111111111111111111111`, System Program) (`F-solana-3`).
  - `asset` (when present) MUST be exactly 33 bytes: byte 0 MUST be `0x00` (SPL Token, `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`) or `0x01` (Token-2022, `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`), followed by the 32-byte mint address which MUST NOT be all `0x00` bytes. Any other byte 0, all-zero mint, or length MUST be rejected (`F-solana-4`).
- **`tvm`**:
  - `network ref` MUST be a 4-byte big-endian signed `int32` (`F-tvm-1`).
  - `anchor` MUST be the 32-byte forwarder code cell hash (`F-tvm-2`).
  - `destination` MUST be exactly 32 bytes representing the basechain (workchain `0`) account ID, MUST NOT be all `0x00` bytes, and carries no bound memo (`F-tvm-3`).
  - `asset` (when present) MUST be the 32-byte basechain jetton master account ID and MUST NOT be all `0x00` bytes (`F-tvm-4`).
- **`sui`**:
  - `network ref` MUST be the 4-byte chain identifier (`F-sui-1`).
  - `anchor` MUST be the 32-byte Registry object ID (`F-sui-2`).
  - `destination` MUST be the 32-byte Sui address and MUST NOT be all `0x00` bytes (`@0x0`) (`F-sui-3`).
  - `asset` (when present) MUST be a valid UTF-8 Move struct tag in the exact canonical form produced by `normalizeStructTag` from `@mysten/sui` `3.2.0`: every package/object address (including inside generic type arguments) MUST be `0x` followed by exactly 64 lowercase hexadecimal digits; generic type arguments MUST be separated by `,` with no surrounding whitespace; module and struct identifiers MUST preserve their exact case; primitive type arguments such as `vector<u8>` MUST appear in canonical lowercase Move syntax; and the native SUI coin type `0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI` MUST NOT appear in the asset term (native SUI is represented by omitting term `0x01`) (`F-sui-4`). For `sui/1` payment IDs, callers pass the bare Move coin type `T` (e.g. `0xdba3...::usdc::USDC`), not the `0x2::coin::Coin<T>` wrapper.
  - Reference `F-sui-4` normalization examples verified against `@mysten/sui` `3.2.0`:
    1. Input: `0xabc::pool::LP<0x2::sui::SUI, 0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC>`
       Canonical: `0x0000000000000000000000000000000000000000000000000000000000000abc::pool::LP<0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI,0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC>`
    2. Input: `0x2::coin::Coin<0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC>`
       Canonical: `0x0000000000000000000000000000000000000000000000000000000000000002::coin::Coin<0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC>`
    3. Input: `0x2::coin::Coin<0xDBA34672E30CB065B1F93E3AB55318768FD6FEF66C15942C9F7CB846E2F900E7::usdc::USDC>`
       Canonical: `0x0000000000000000000000000000000000000000000000000000000000000002::coin::Coin<0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC>`
    4. Input: `0xabc::wrap::W<vector<u8>, 0x2::coin::Coin<0x2::sui::SUI>>`
       Canonical: `0x0000000000000000000000000000000000000000000000000000000000000abc::wrap::W<vector<u8>,0x0000000000000000000000000000000000000000000000000000000000000002::coin::Coin<0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI>>`
- **`near`**:
  - `network ref` MUST be 1 to 32 bytes of lowercase ASCII matching `[a-z0-9-]+` (`F-near-1`).
  - `anchor` MUST be the 32-byte global contract code hash (SHA-256 of the contract Wasm) (`F-near-2`).
  - `destination` (`F-near-3`) and `asset` (`F-near-4`, when present) MUST be valid NEAR account IDs matching `near-account-id` `3.0.0`: 2 to 64 ASCII bytes using only lowercase letters `a-z`, digits `0-9`, and separators `-`, `_`, `.`; MUST NOT begin or end with a separator; MUST NOT contain two consecutive separators (in any combination, e.g. `..`, `-_`, `--`); and MUST NOT contain uppercase characters. Named accounts, 64-hex NEAR implicit accounts, 63-hex named accounts, and `0x` + 40 lowercase hex ETH-implicit accounts all satisfy this rule.

---

## 3. Terms registry

Term tags are registered in `id/terms.csv`, which is append-only. Tags MUST NEVER be renumbered or reused.

### 3.1 Tag ranges

| Tag range | Range class | Normative behaviour |
| --- | --- | --- |
| `0x00` | `reserved` | MUST be rejected (`P11`, `ID_TERM_ORDER`). |
| `0x01`..`0x03` | `core` | Closed core range. Known to all v2 decoders; MUST satisfy `P12` (`ID_TERM_VALUE`). |
| `0x04`..`0x7f` | `optional` | A reader that does not recognize a tag in this range MUST preserve its raw bytes and MAY ignore its semantics. |
| `0x80`..`0xff` | `must-understand` | A decoder MUST still decode the payload and preserve the term's raw bytes, MUST mark the decoded ID as `payable = false`, and a payer UI MUST refuse to instruct the payer what to send. Recovery and sweeping MUST NOT be blocked by unknown terms. |

### 3.2 Assigned core terms

| Tag | Name | Range | Value encoding | Normative rules |
| --- | --- | --- | --- | --- |
| `0x00` | `-` | `reserved` | `none` | MUST be rejected (`P11`, `ID_TERM_ORDER`). |
| `0x01` | `asset` | `core` | `family` | Omission means the network's native coin. When present, MUST NOT be empty (`P12`, `ID_TERM_VALUE`) and for known `(family, scheme)` MUST satisfy `F-<family>-4` (`ID_TERM_VALUE`). |
| `0x02` | `amount` | `core` | `uint:1-32` | Atomic units of the asset. MUST be a minimal non-zero big-endian integer of 1 to 32 bytes (`P12`, `ID_TERM_VALUE`). |
| `0x03` | `quote_expiry` | `core` | `uint:1-8` | Unix timestamp in seconds. MUST be a minimal non-zero big-endian integer of 1 to 8 bytes (`P12`, `ID_TERM_VALUE`). Advisory for payer UIs only; an ID never expires for receiving or sweeping. |

---

## 4. Canonical rules

Decoders MUST reject every non-canonical payload and MUST NOT silently normalize input. After parsing, every decoder MUST re-encode the decoded fields and verify byte-for-byte equality with the input payload (`P13`, `ID_NONCANONICAL`).

Every rule below has a permanent rule ID and exactly one error code. Rule IDs MUST NEVER be renumbered or reused. When a family rule (`F-<family>-<n>`) refines `P8`, `P9`, `P10`, or `P12`, a decoder that knows that family (and scheme, for `P9`, `P10`, `P12`) MUST report the specific `F-<family>-<n>` rule ID with the corresponding error code.

### 4.1 Payload rules (`P1` to `P13`)

| Rule ID | Normative requirement | Error code |
| --- | --- | --- |
| `P1` | Payload length MUST be at most 512 bytes. | `ID_TOO_LONG` |
| `P2` | Byte 0 (`format`) MUST be `0x02`. | `ID_FORMAT` |
| `P3` | `family` MUST NOT be `0x00`, and an escaped `family` (`0xff` prefix) MUST decode to a `u16` value `>= 0x0100`. | `ID_FAMILY` |
| `P4` | `scheme` MUST NOT be `0x00`. | `ID_SCHEME` |
| `P5` | Every length `< 255` MUST use the single-byte form; the `0xff` + `u16` long form MUST ONLY be used for lengths `>= 255`. | `ID_LENGTH` |
| `P6` | No field, nonce, or term MAY run past the end of the payload: every length-prefixed slice MUST fit, exactly 16 nonce bytes MUST remain after `destination`, and the payload MUST end cleanly on a term boundary. | `ID_TRUNCATED` |
| `P7` | `network ref`, `anchor`, and `destination` MUST each be non-empty (length `>= 1`). | `ID_FIELD_EMPTY` |
| `P8` | For known families, `network ref` MUST satisfy `F-<family>-1`. | `ID_NETWORK` |
| `P9` | For known `(family, scheme)`, `anchor` MUST satisfy `F-<family>-2`. | `ID_ANCHOR` |
| `P10` | For known `(family, scheme)`, `destination` MUST satisfy `F-<family>-3`. | `ID_DESTINATION` |
| `P11` | Term tags MUST be non-zero (`>= 0x01`), strictly ascending, and free of duplicates. | `ID_TERM_ORDER` |
| `P12` | Known core term values MUST satisfy Section 3.2: `0x01` (`asset`) MUST be non-empty and satisfy `F-<family>-4` for known `(family, scheme)`; `0x02` (`amount`) MUST be a minimal non-zero uint of 1..32 bytes; `0x03` (`quote_expiry`) MUST be a minimal non-zero uint of 1..8 bytes. | `ID_TERM_VALUE` |
| `P13` | Re-encoding the parsed fields MUST produce bytes identical to the input payload. | `ID_NONCANONICAL` |

### 4.2 Family rules (`F-<family>-1` to `F-<family>-4`)

These rules apply when the decoder knows the family (`F-*-1`) or the family and scheme `1` (`F-*-2`, `F-*-3`, `F-*-4`).

| Rule ID | Field | Normative requirement | Error code |
| --- | --- | --- | --- |
| `F-eip155-1` | `network ref` | Minimal non-zero BE uint, 1 to 32 bytes. | `ID_NETWORK` |
| `F-eip155-2` | `anchor` | Exactly 20 bytes. | `ID_ANCHOR` |
| `F-eip155-3` | `destination` | Exactly 20 bytes; MUST NOT be all `0x00`. | `ID_DESTINATION` |
| `F-eip155-4` | `asset` | Exactly 20 bytes; MUST NOT be all `0x00`. | `ID_TERM_VALUE` |
| `F-tron-1` | `network ref` | Minimal non-zero BE uint, 1 to 32 bytes. | `ID_NETWORK` |
| `F-tron-2` | `anchor` | Exactly 20 bytes (VM form, without `0x41`). | `ID_ANCHOR` |
| `F-tron-3` | `destination` | Exactly 20 bytes (VM form); MUST NOT be all `0x00`. | `ID_DESTINATION` |
| `F-tron-4` | `asset` | Either exactly 20 bytes not all `0x00` (TRC-20), or `0x10` followed by a minimal non-zero BE uint of 1 to 8 bytes (TRC-10). | `ID_TERM_VALUE` |
| `F-solana-1` | `network ref` | Exactly 32 bytes. | `ID_NETWORK` |
| `F-solana-2` | `anchor` | Exactly 32 bytes. | `ID_ANCHOR` |
| `F-solana-3` | `destination` | Exactly 32 bytes; MUST NOT be all `0x00`. | `ID_DESTINATION` |
| `F-solana-4` | `asset` | Exactly 33 bytes; byte 0 MUST be `0x00` or `0x01`, and bytes 1..32 (mint) MUST NOT be all `0x00`. | `ID_TERM_VALUE` |
| `F-tvm-1` | `network ref` | Exactly 4 bytes (signed int32 BE). | `ID_NETWORK` |
| `F-tvm-2` | `anchor` | Exactly 32 bytes. | `ID_ANCHOR` |
| `F-tvm-3` | `destination` | Exactly 32 bytes (workchain 0 account ID; no bound memo); MUST NOT be all `0x00`. | `ID_DESTINATION` |
| `F-tvm-4` | `asset` | Exactly 32 bytes; MUST NOT be all `0x00`. | `ID_TERM_VALUE` |
| `F-sui-1` | `network ref` | Exactly 4 bytes. | `ID_NETWORK` |
| `F-sui-2` | `anchor` | Exactly 32 bytes. | `ID_ANCHOR` |
| `F-sui-3` | `destination` | Exactly 32 bytes; MUST NOT be all `0x00`. | `ID_DESTINATION` |
| `F-sui-4` | `asset` | Valid UTF-8 canonical Move coin type matching `@mysten/sui` `3.2.0` `normalizeStructTag` (all addresses `0x` + 64 lowercase hex, generic params joined by `,` with no spaces, identifier case preserved); MUST NOT be native SUI (`0x000...0002::sui::SUI`). | `ID_TERM_VALUE` |
| `F-near-1` | `network ref` | 1 to 32 ASCII bytes matching `[a-z0-9-]+`. | `ID_NETWORK` |
| `F-near-2` | `anchor` | Exactly 32 bytes. | `ID_ANCHOR` |
| `F-near-3` | `destination` | 2 to 64 ASCII bytes matching `near-account-id` `3.0.0` (`[a-z0-9._-]`, no leading/trailing separator, no consecutive separators). | `ID_DESTINATION` |
| `F-near-4` | `asset` | 2 to 64 ASCII bytes matching `near-account-id` `3.0.0` (`[a-z0-9._-]`, no leading/trailing separator, no consecutive separators). | `ID_TERM_VALUE` |

Note on anchor verification: a successful decode proves only structural and canonical validity. Verifying that `anchor` matches real zkpay contract code is a separate step defined per scheme in `schemes/` and MUST succeed before deriving a deposit address.

---

## 5. Digest and payment ref

### 5.1 Digest

The `digest` of a payment ID MUST be computed as:

```text
digest = keccak256(payload)
```

where `keccak256` is the original Keccak-256 hash (padding `0x01`, NOT NIST SHA3-256) computed over the raw canonical payload bytes (NOT over the bech32m text). No extra domain prefix is added because `format` (byte 0) and `family` (byte 1) already domain-separate the payload.

The hexadecimal representation of `digest` (`digestHex`) MUST be 64 lowercase hexadecimal characters with no `0x` prefix.

### 5.2 Payment ref

The `payment ref` MUST be derived from `digest` as follows:

1. Take the first 50 bits (most significant bit first) of `digest` (bytes `0..5` plus the top 2 bits of byte `6`).
2. Split those 50 bits into ten 5-bit unsigned integers `g_0 .. g_9` in big-endian bit order.
3. Map each 5-bit integer through the Crockford base32 alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (uppercase).
4. Format as `<5 chars>-<5 chars>` (11 ASCII characters total).

When parsing user-entered payment refs (`parsePaymentRef`), parsers SHOULD accept case-insensitive input, ignore ASCII hyphens and spaces, map `I`/`i`/`L`/`l` to `1` and `O`/`o` to `0`, and reject inputs that do not yield exactly 10 Crockford symbols.

---

## 6. Text form

The text encoding of a payment ID payload MUST be bech32m [BIP-350] (checksum constant `0x2bc830a3`) with the human-readable part (HRP) `zkpay`.

- `encodeId` MUST output lowercase characters.
- The `1` in `zkpay1` is the bech32m separator character, NOT a version number.
- The 90-character length limit of [BIP-173] does NOT apply; the length limit is `52..832` characters (`25..512` payload bytes).
- Uppercase input decodes to the exact same payload as lowercase input (to permit QR alphanumeric mode).

### 6.1 `decodeId(text)`: the order of checks

`decodeId` is strict and MUST evaluate the following checks in exact order, stopping at the first failure and reporting its rule ID and error code:

| Order | Rule ID | Normative check | Error code |
| --- | --- | --- | --- |
| 1 | `T1` | Input length MUST be between `52` and `832` characters inclusive, checked before any decoding work. | `ID_TEXT_LENGTH` |
| 2 | `T2` | Input MUST be either all lowercase or all uppercase (no mixed ASCII letter case). | `ID_TEXT_CASE` |
| 3 | `T3` | After ASCII-only lowercasing (`A`..`Z` to `a`..`z`, never Unicode case folding), split at the last `1`; the HRP before the separator MUST be exactly ASCII `zkpay`. | `ID_TEXT_HRP` |
| 4 | `T4` | Every character after the separator MUST belong to the ASCII bech32 alphabet `qpzry9x8gf2tvdw0s3jn54khce6mua7l` (non-ASCII look-alikes such as `U+212A` Kelvin sign MUST be rejected). | `ID_TEXT_CHARSET` |
| 5 | `T5` | The 6-character checksum MUST verify under the bech32m constant (`0x2bc830a3`), unless `T6` matches. | `ID_TEXT_CHECKSUM` |
| 6 | `T6` | If `T5` fails and the checksum verifies under the original bech32 constant (`1`), the decoder MUST report `T6` instead of `T5`. | `ID_TEXT_BECH32` |
| 7 | `T7` | Convert the 5-bit data groups (excluding the 6 checksum symbols) to 8-bit bytes: leftover padding bits MUST be fewer than 5 bits and MUST all be `0`. | `ID_TEXT_PADDING` |
| 8 | - | Decode the resulting bytes according to Section 4 (`P1`..`P13` and `F-<family>-<n>`). Failures report the payload or family rule ID and error code. | `P*` / `F-*` code |

---

## Appendix A (Informative)

This appendix is non-normative. It documents recommended application conventions and worked reference values that align with this specification.

### A.1 `parse(input)` dispatch order (Informative)

Applications using `@zkpay/core`'s `parse(input)` trim surrounding whitespace, reject inputs over 8,192 UTF-8 bytes with `PARSE_INPUT_TOO_LONG` (no rule ID), and strip internal ASCII whitespace (` `, `\t`, `\r`, `\n`) only when the trimmed input begins with `zkpay1` (case-insensitive). Matching proceeds in order:

1. Starts with `zkpay1` (case-insensitive): run strict `decodeId` (errors are returned directly).
2. `http://` or `https://` URL on any host: extract IDs from `/p/<id>`, `/#/p/<id>`, `/P/<ID>`, `/x/<id>`, `/#/x/<id>`, `/o#<id>,<id>,...`, or `/#/o/<id>,<id>` and run step 1 once (no nested URLs). `/r/<digest>` and `/o/<handle>` return a server-lookup candidate.
3. Chain-native payment URI (`ethereum:`, `solana:`, `ton://`, `tron:`, `sui:`, `near:`): return a `chainRequest` candidate.
4. Transaction hash candidate.
5. Bare address candidate of any known family.
6. Payment ref (`XXXXX-XXXXX`) or 64-hex digest: return a server-lookup candidate.
7. Otherwise return `unknown`.

When shapes in steps 4 through 6 overlap (for example `0x` + 64 hex, or 64 bare hex), all matching candidates are returned in step order without guessing.

### A.2 Worked example, byte by byte (Informative)

An `eip155/1` ID on Base (`8453`) for `100` USDC (`100_000_000` atomic units) with `quote_expiry = 1767225600` (`2026-01-01T00:00:00Z`), dummy anchor `0xa1 * 20`, dummy destination `0x11 * 20`, and nonce `9f3a6c1e5b7d2048aa61c3f09e4d7b12`:

Payload (98 bytes, lowercase hex):

```text
02010102210514a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a11411111111111111111111111111111111111111119f3a6c1e5b7d2048aa61c3f09e4d7b120114833589fcd6edb6e08f4c7c32d4f71b54bda02913020405f5e10003046955b900
```

| Offset | Length | Hex | Field |
| --- | --- | --- | --- |
| 0 | 1 | `02` | `format` = `0x02` |
| 1 | 1 | `01` | `family` = `eip155` |
| 2 | 1 | `01` | `scheme` = `1` (`eip155/1`) |
| 3 | 1 | `02` | `network ref` length = 2 |
| 4 | 2 | `2105` | `network ref` = 8453 (Base) |
| 6 | 1 | `14` | `anchor` length = 20 |
| 7 | 20 | `a1a1...a1` | `anchor` (dummy factory address) |
| 27 | 1 | `14` | `destination` length = 20 |
| 28 | 20 | `1111...11` | `destination` (dummy merchant address) |
| 48 | 16 | `9f3a6c1e5b7d2048aa61c3f09e4d7b12` | `nonce` |
| 64 | 2 | `01 14` | term `0x01` (`asset`), length = 20 |
| 66 | 20 | `833589fcd6edb6e08f4c7c32d4f71b54bda02913` | Base USDC contract |
| 86 | 2 | `02 04` | term `0x02` (`amount`), length = 4 |
| 88 | 4 | `05f5e100` | `100000000` atomic units |
| 92 | 2 | `03 04` | term `0x03` (`quote_expiry`), length = 4 |
| 94 | 4 | `6955b900` | `1767225600` (`2026-01-01T00:00:00Z`) |

Derived values:

- Text form (169 characters):
  `zkpay1qgqszq3pq522rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs3gyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3r8e6ds09klfqfz4xrslsnexhkyspzjpntz0u6mkmdcy0f37r948hrd2tmgpfzvpqgp04uyqqxprf2kusquua06c`
- `digestHex`: `3f0600fcc50ceefd8f341971433bba95c028b157c678c103e8af2fc4e8466437`
- `paymentRef`: `7W301-Z651K`

### A.3 Marked-group display rule (Informative)

To help users verify full addresses across devices and resist head/tail address-poisoning attacks:

1. Start from the canonical display address text produced by the family adapter (`formatAddress`).
2. Exception for human-readable NEAR named accounts: if the address contains `.` and is neither a `0u` universal account nor a 64-hex implicit account, do not split it; return `{ groups: [text], index: -1 }`.
3. Split `text` from left to right into chunks of 4 characters (the final chunk may be shorter). Let `n` be the number of chunks.
4. If `n >= 5`: compute `h = keccak256(utf8(text))`, take `u = uint32_be(h[0..4])`, and mark index `2 + (u mod (n - 4))`.
5. If `n < 5`: mark index `floor((n - 1) / 2)`.

Reference outputs:

- `0x9F3a6c1e5B7D2048aA61c3f09E4D7B12AA61C3F0` -> index `3`: `0x9F 3a6c 1e5B [7D20] 48aA 61c3 f09E 4D7B 12AA 61C3 F0`
- `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t` -> index `2`: `TR7N Hqje [KQxG] TCi8 q8ZY 4pL8 otSz gjLj 6t`
- `merchant.near` -> `{ groups: ["merchant.near"], index: -1 }`

### A.4 Nonce generation (Informative)

- Random (default): 16 cryptographically secure random bytes (`crypto.getRandomValues`).
- Order-bound (deterministic, private): `HMAC-SHA256(key = merchant_secret, message = utf8(order_id))[0..16]`, where `merchant_secret` is at least 32 random bytes, used for nothing else, and never transmitted to zkpay. Note: reusing the same `(merchant_secret, order_id)` across multiple networks or retries emits the same 16-byte plaintext `nonce`; merchants who want cross-chain or per-attempt unlinkability can include a domain suffix in `order_id` (e.g. `order-1001:eip155:8453`).

Reference vector: for `secret = 000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f` and `order_id = "order-1001"`, the nonce is `83e4cc913a2c0be29d6fe1ef28509887`.

---

## References

- [RFC 2119] Bradner, S., "Key words for use in RFCs to Indicate Requirement Levels", BCP 14, RFC 2119, March 1997.
- [RFC 8174] Leiba, B., "Ambiguity of Uppercase vs Lowercase in RFC 2119 Key Words", BCP 14, RFC 8174, May 2017.
- [BIP-173] Wuille, P., Maxwell, G., "Base32 address format for native v0-16 witness outputs", 2017.
- [BIP-350] Wuille, P., "Bech32m format for v1+ witness addresses", 2020.
