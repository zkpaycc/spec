import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bech32, bech32m } from 'bech32';

/**
 * Independent reference encoder for zkpay format `0x02`.
 * Uses `bech32` 2.0.0 and `@noble/hashes` 2.5.1 only, never `@scure/base` or `@zkpay/*`, so the vectors do not test the SDK against itself.
 */

export const FORMAT_V2 = 0x02;
export const HRP = 'zkpay';
export const MAX_TEXT_LENGTH = 832;
export const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export interface ReferenceTerm {
  readonly tag: number;
  readonly value: string; // lowercase hex
}

export interface ReferenceFields {
  readonly family: number;
  readonly scheme: number;
  readonly networkRef: string; // lowercase hex
  readonly anchor: string; // lowercase hex
  readonly destination: string; // lowercase hex
  readonly nonce: string; // lowercase hex (16 bytes)
  readonly terms: readonly ReferenceTerm[];
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new Error(`Invalid hex string: "${hex}"`);
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) {
    out += b.toString(16).padStart(2, '0');
  }
  return out;
}

export function utf8ToHex(text: string): string {
  return bytesToHex(new TextEncoder().encode(text));
}

function pushLength(length: number, out: number[]): void {
  if (length < 0 || length > 0xffff) {
    throw new Error(`Length out of range: ${String(length)}`);
  }
  if (length < 255) {
    out.push(length);
  } else {
    out.push(0xff, (length >> 8) & 0xff, length & 0xff);
  }
}

export function encodePayloadBytes(fields: ReferenceFields): Uint8Array {
  const out: number[] = [FORMAT_V2];
  if (fields.family <= 0xfe) {
    out.push(fields.family);
  } else {
    out.push(0xff, (fields.family >> 8) & 0xff, fields.family & 0xff);
  }
  out.push(fields.scheme);

  for (const hex of [fields.networkRef, fields.anchor, fields.destination]) {
    const slice = hexToBytes(hex);
    pushLength(slice.length, out);
    for (const b of slice) out.push(b);
  }

  const nonce = hexToBytes(fields.nonce);
  for (const b of nonce) out.push(b);

  for (const term of fields.terms) {
    const val = hexToBytes(term.value);
    out.push(term.tag);
    pushLength(val.length, out);
    for (const b of val) out.push(b);
  }

  return Uint8Array.from(out);
}

export function encodeBech32mId(payload: Uint8Array): string {
  const words = bech32m.toWords(payload);
  return bech32m.encode(HRP, words, MAX_TEXT_LENGTH);
}

export function encodeLegacyBech32Id(payload: Uint8Array): string {
  const words = bech32.toWords(payload);
  return bech32.encode(HRP, words, MAX_TEXT_LENGTH);
}

export function tryDecodeBech32m(text: string): { prefix: string; words: number[] } | null {
  try {
    return bech32m.decode(text, MAX_TEXT_LENGTH);
  } catch {
    return null;
  }
}

export function tryDecodeLegacyBech32(text: string): { prefix: string; words: number[] } | null {
  try {
    return bech32.decode(text, MAX_TEXT_LENGTH);
  } catch {
    return null;
  }
}

export function digestHex(payload: Uint8Array): string {
  return bytesToHex(keccak_256(payload));
}

export function paymentRefFromDigestHex(digest: string): string {
  const bytes = hexToBytes(digest);
  let top56 = 0n;
  for (let i = 0; i < 7; i += 1) {
    top56 = (top56 << 8n) | BigInt(bytes[i] ?? 0);
  }
  const top50 = top56 >> 6n;
  let chars = '';
  for (let i = 9; i >= 0; i -= 1) {
    const idx = Number((top50 >> BigInt(i * 5)) & 0x1fn);
    chars += CROCKFORD[idx] ?? '';
  }
  return `${chars.slice(0, 5)}-${chars.slice(5, 10)}`;
}

export function markedGroup(addressText: string): { groups: string[]; index: number } {
  const isNearNamed =
    addressText.includes('.') &&
    !addressText.startsWith('0u') &&
    !/^[0-9a-f]{64}$/.test(addressText);
  if (isNearNamed) {
    return { groups: [addressText], index: -1 };
  }

  const groups: string[] = [];
  for (let i = 0; i < addressText.length; i += 4) {
    groups.push(addressText.slice(i, i + 4));
  }
  const n = groups.length;
  if (n < 5) {
    return { groups, index: Math.floor((n - 1) / 2) };
  }
  const h = keccak_256(new TextEncoder().encode(addressText));
  const u =
    (((h[0] ?? 0) << 24) | ((h[1] ?? 0) << 16) | ((h[2] ?? 0) << 8) | (h[3] ?? 0)) >>> 0;
  return { groups, index: 2 + (u % (n - 4)) };
}

export function hmacOrderNonceHex(secretHex: string, orderId: string): string {
  const mac = hmac(sha256, hexToBytes(secretHex), new TextEncoder().encode(orderId));
  return bytesToHex(mac.slice(0, 16));
}
