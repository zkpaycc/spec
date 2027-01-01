import { ed25519 } from '@noble/curves/ed25519.js';
import { blake2b } from '@noble/hashes/blake2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { base58 } from '@scure/base';
import { bech32m } from 'bech32';
import {
  FORMAT_V2,
  HRP,
  MAX_TEXT_LENGTH,
  bytesToHex,
  digestHex,
  encodeBech32mId,
  encodePayloadBytes,
  hexToBytes,
  type ReferenceFields,
  type ReferenceTerm,
} from '../format-vectors/encode.ts';

export const SOLANA_ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const SOLANA_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const SOLANA_TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

const EIP155_DEPOSIT_CREATION_PREFIX = hexToBytes('61004780600c6000396000f3');
const EIP155_DEPOSIT_RUNTIME_HEAD = hexToBytes('36600557005b363d3d373d3d3d363d73');
const EIP155_DEPOSIT_RUNTIME_MID = hexToBytes('5af43d82803e903d91603157fd5bf3');
const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress');
const ZKPAY_SEED = new TextEncoder().encode('zkpay');

const SUI_DERIVED_OBJECT_KEY_TYPE_TAG_BCS = concatBytes(
  new Uint8Array([0x07]),
  padLeft32(new Uint8Array([0x02])),
  bcsString('derived_object'),
  bcsString('DerivedObjectKey'),
  new Uint8Array([0x01, 0x06, 0x01]),
);

const SUI_DERIVED_REGISTRY_KEY_TYPE_TAG_BCS = concatBytes(
  new Uint8Array([0x07]),
  padLeft32(new Uint8Array([0x02])),
  bcsString('derived_object'),
  bcsString('DerivedObjectKey'),
  new Uint8Array([0x01, 0x02]),
);

export function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

export function strip0x(hex: string): string {
  return hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
}

export function padLeft32(bytes: Uint8Array): Uint8Array {
  if (bytes.length > 32) {
    throw new RangeError(`Cannot left-pad ${String(bytes.length)} bytes to 32`);
  }
  const out = new Uint8Array(32);
  out.set(bytes, 32 - bytes.length);
  return out;
}

function encodeUleb128(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`Invalid ULEB128 value: ${String(value)}`);
  }
  const out: number[] = [];
  let v = value;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return Uint8Array.from(out);
}

function encodeU64Le(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out;
}

function bcsString(text: string): Uint8Array {
  const utf8 = new TextEncoder().encode(text);
  return concatBytes(encodeUleb128(utf8.length), utf8);
}

export function encodeMinimalUintHex(value: bigint): string {
  if (value < 0n) {
    throw new RangeError(`Negative uint value: ${value.toString(10)}`);
  }
  if (value === 0n) return '00';
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  return hex;
}

export function deterministicVectorNonceHex(
  scheme: string,
  network: string,
  caseName: string,
): string {
  const preimage = new TextEncoder().encode(
    `zkpay/deposit-vector/${scheme}/${network}/${caseName}`,
  );
  return bytesToHex(sha256(preimage).slice(0, 16));
}

export function mintReferenceId(fields: ReferenceFields): {
  readonly id: string;
  readonly payload: Uint8Array;
  readonly payloadHex: string;
  readonly digestHex: string;
} {
  const payload = encodePayloadBytes(fields);
  return {
    id: encodeBech32mId(payload),
    payload,
    payloadHex: bytesToHex(payload),
    digestHex: `0x${digestHex(payload)}`,
  };
}

export interface DecodedReferenceId {
  readonly family: number;
  readonly scheme: number;
  readonly networkRef: Uint8Array;
  readonly anchor: Uint8Array;
  readonly destination: Uint8Array;
  readonly nonce: Uint8Array;
  readonly terms: readonly ReferenceTerm[];
  readonly payload: Uint8Array;
  readonly digest: Uint8Array;
  readonly digestHex: string;
}

function readLength(buf: Uint8Array, cursor: { pos: number }): number {
  const first = buf[cursor.pos];
  if (first === undefined) throw new RangeError('Truncated length byte');
  cursor.pos += 1;
  if (first !== 0xff) return first;
  const hi = buf[cursor.pos];
  const lo = buf[cursor.pos + 1];
  if (hi === undefined || lo === undefined) throw new RangeError('Truncated extended length');
  cursor.pos += 2;
  return (hi << 8) | lo;
}

function readSlice(buf: Uint8Array, cursor: { pos: number }, len: number): Uint8Array {
  if (cursor.pos + len > buf.length) throw new RangeError('Truncated payload slice');
  const slice = buf.slice(cursor.pos, cursor.pos + len);
  cursor.pos += len;
  return slice;
}

export function decodeReferenceId(idText: string): DecodedReferenceId {
  const decoded = bech32m.decode(idText, MAX_TEXT_LENGTH);
  if (decoded.prefix !== HRP) {
    throw new Error(`Unexpected HRP "${decoded.prefix}", expected "${HRP}"`);
  }
  const payload = Uint8Array.from(bech32m.fromWords(decoded.words));
  const cursor = { pos: 0 };

  const format = payload[cursor.pos];
  cursor.pos += 1;
  if (format !== FORMAT_V2) {
    throw new Error(`Unsupported format byte 0x${(format ?? 0).toString(16)}`);
  }

  let family = payload[cursor.pos];
  if (family === undefined) throw new RangeError('Truncated family byte');
  cursor.pos += 1;
  if (family === 0xff) {
    const hi = payload[cursor.pos];
    const lo = payload[cursor.pos + 1];
    if (hi === undefined || lo === undefined) throw new RangeError('Truncated extended family');
    cursor.pos += 2;
    family = (hi << 8) | lo;
  }

  const scheme = payload[cursor.pos];
  if (scheme === undefined) throw new RangeError('Truncated scheme byte');
  cursor.pos += 1;

  const networkRef = readSlice(payload, cursor, readLength(payload, cursor));
  const anchor = readSlice(payload, cursor, readLength(payload, cursor));
  const destination = readSlice(payload, cursor, readLength(payload, cursor));
  const nonce = readSlice(payload, cursor, 16);

  const terms: ReferenceTerm[] = [];
  while (cursor.pos < payload.length) {
    const tag = payload[cursor.pos];
    if (tag === undefined) break;
    cursor.pos += 1;
    const len = readLength(payload, cursor);
    const val = readSlice(payload, cursor, len);
    terms.push({ tag, value: bytesToHex(val) });
  }

  const digest = keccak_256(payload);
  return {
    family,
    scheme,
    networkRef,
    anchor,
    destination,
    nonce,
    terms,
    payload,
    digest,
    digestHex: `0x${bytesToHex(digest)}`,
  };
}

export function toEip55(bytes20: Uint8Array): string {
  if (bytes20.length !== 20) {
    throw new RangeError(`Expected 20-byte EVM address, got ${String(bytes20.length)}`);
  }
  const lower = bytesToHex(bytes20);
  const hashHex = bytesToHex(keccak_256(new TextEncoder().encode(lower)));
  let out = '0x';
  for (let i = 0; i < 40; i += 1) {
    const ch = lower[i] ?? '';
    const nibble = Number.parseInt(hashHex[i] ?? '0', 16);
    out += nibble >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

export function computeCreate2Address(
  deployer20: Uint8Array,
  salt32: Uint8Array,
  initcodeHash32: Uint8Array,
): Uint8Array {
  if (deployer20.length !== 20 || salt32.length !== 32 || initcodeHash32.length !== 32) {
    throw new RangeError('Invalid CREATE2 input lengths');
  }
  return keccak_256(concatBytes(new Uint8Array([0xff]), deployer20, salt32, initcodeHash32)).slice(
    12,
  );
}

export function deriveEip155Deposit(
  factory20: Uint8Array,
  implementation20: Uint8Array,
  destination20: Uint8Array,
  digest32: Uint8Array,
): { readonly raw: Uint8Array; readonly address: string } {
  if (
    factory20.length !== 20 ||
    implementation20.length !== 20 ||
    destination20.length !== 20 ||
    digest32.length !== 32
  ) {
    throw new RangeError('Invalid eip155/1 derivation input lengths');
  }
  const initcode = concatBytes(
    EIP155_DEPOSIT_CREATION_PREFIX,
    EIP155_DEPOSIT_RUNTIME_HEAD,
    implementation20,
    EIP155_DEPOSIT_RUNTIME_MID,
    destination20,
  );
  const raw = computeCreate2Address(factory20, digest32, keccak_256(initcode));
  return { raw, address: toEip55(raw) };
}

function isOnEd25519Curve(bytes32: Uint8Array): boolean {
  try {
    ed25519.Point.fromBytes(bytes32);
    return true;
  } catch {
    return false;
  }
}

export function deriveSolanaPda(
  seeds: readonly Uint8Array[],
  programId32: Uint8Array,
): { readonly raw: Uint8Array; readonly address: string; readonly bump: number } {
  if (programId32.length !== 32) {
    throw new RangeError(`Expected 32-byte Solana program ID, got ${String(programId32.length)}`);
  }
  for (let bump = 255; bump >= 0; bump -= 1) {
    const candidate = sha256(
      concatBytes(...seeds, new Uint8Array([bump]), programId32, PDA_MARKER),
    );
    if (!isOnEd25519Curve(candidate)) {
      return { raw: candidate, address: base58.encode(candidate), bump };
    }
  }
  throw new Error('Unable to find off-curve Solana PDA');
}

export function deriveSolanaDeposit(
  programId32: Uint8Array,
  destination32: Uint8Array,
  digest32: Uint8Array,
): { readonly raw: Uint8Array; readonly address: string; readonly bump: number } {
  if (destination32.length !== 32 || digest32.length !== 32) {
    throw new RangeError('Invalid solana/1 derivation input lengths');
  }
  return deriveSolanaPda([ZKPAY_SEED, destination32, digest32], programId32);
}

export function deriveSolanaAta(
  owner32: Uint8Array,
  tokenProgram32: Uint8Array,
  mint32: Uint8Array,
): { readonly raw: Uint8Array; readonly address: string; readonly bump: number } {
  const ataProgram32 = base58.decode(SOLANA_ATA_PROGRAM_ID);
  return deriveSolanaPda([owner32, tokenProgram32, mint32], ataProgram32);
}

export function deriveSuiDeposit(
  registry32: Uint8Array,
  destination32: Uint8Array,
  digest32: Uint8Array,
): { readonly raw: Uint8Array; readonly address: string } {
  if (registry32.length !== 32 || destination32.length !== 32 || digest32.length !== 32) {
    throw new RangeError('Invalid sui/1 derivation input lengths');
  }
  const key64 = concatBytes(destination32, digest32);
  const bcsKey = concatBytes(encodeUleb128(key64.length), key64);
  const preimage = concatBytes(
    new Uint8Array([0xf0]),
    registry32,
    encodeU64Le(bcsKey.length),
    bcsKey,
    SUI_DERIVED_OBJECT_KEY_TYPE_TAG_BCS,
  );
  const raw = blake2b(preimage, { dkLen: 32 });
  return { raw, address: `0x${bytesToHex(raw)}` };
}

/** Derives the shared `Registry` object ID for shard `index` under `root32`. */
export function deriveSuiRegistryId(
  root32: Uint8Array,
  index: bigint,
): { readonly raw: Uint8Array; readonly address: string } {
  if (root32.length !== 32) {
    throw new RangeError('Invalid sui/1 root length');
  }
  if (index < 0n || index > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError('Invalid sui/1 registry index');
  }
  const indexBytes = new Uint8Array(8);
  new DataView(indexBytes.buffer).setBigUint64(0, index, true);
  const preimage = concatBytes(
    new Uint8Array([0xf0]),
    root32,
    encodeU64Le(indexBytes.length),
    indexBytes,
    SUI_DERIVED_REGISTRY_KEY_TYPE_TAG_BCS,
  );
  const raw = blake2b(preimage, { dkLen: 32 });
  return { raw, address: `0x${bytesToHex(raw)}` };
}

export function parseSuiRegistryBcs(
  bcs: Uint8Array,
): { readonly id: string; readonly root: string; readonly index: bigint } | null {
  if (bcs.length !== 72) return null;
  const view = new DataView(bcs.buffer, bcs.byteOffset, bcs.byteLength);
  return {
    id: `0x${bytesToHex(bcs.subarray(0, 32))}`,
    root: `0x${bytesToHex(bcs.subarray(32, 64))}`,
    index: view.getBigUint64(64, true),
  };
}

/** The id of the object that a transaction created at `index`, counted from 0. */
export function deriveSuiCreatedId(transaction: Uint8Array, index: number): string {
  const digest = blake2b(
    concatBytes(new TextEncoder().encode('TransactionData::'), transaction),
    { dkLen: 32 },
  );
  const preimage = concatBytes(new Uint8Array([0xf1]), digest, encodeU64Le(index));
  return `0x${bytesToHex(blake2b(preimage, { dkLen: 32 }))}`;
}

export function encodeBase58(bytes: Uint8Array): string {
  return base58.encode(bytes);
}

export function decodeBase58(text: string): Uint8Array {
  return base58.decode(text);
}

export { bytesToHex, hexToBytes };
