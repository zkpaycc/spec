#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

const MIN_NODE_MAJOR = 26;
const HRP = 'zkpay';
const MIN_TEXT_LEN = 52;
const MAX_TEXT_LEN = 832;
const MAX_PAYLOAD_BYTES = 512;
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;
const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const BECH32_REV = new Int8Array(128).fill(-1);
for (let i = 0; i < BECH32_CHARSET.length; i += 1) {
  BECH32_REV[BECH32_CHARSET.charCodeAt(i)] = i;
}

const FAMILY_NAMES = new Map([
  [1, 'eip155'],
  [2, 'tron'],
  [3, 'solana'],
  [4, 'tvm'],
  [5, 'sui'],
  [8, 'near'],
]);

const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_ROTC = [
  1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14, 27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
];
const KECCAK_PILN = [
  10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
];
const MASK64 = 0xffffffffffffffffn;

/**
 * @param {bigint} x
 * @param {number} n
 * @returns {bigint}
 */
function rotl64(x, n) {
  const s = BigInt(n);
  return ((x << s) | (x >> (64n - s))) & MASK64;
}

/**
 * @param {bigint[]} st
 * @returns {void}
 */
function keccakF1600(st) {
  /** @type {bigint[]} */
  const bc = [0n, 0n, 0n, 0n, 0n];
  for (let round = 0; round < 24; round += 1) {
    for (let i = 0; i < 5; i += 1) {
      bc[i] =
        (st[i] ?? 0n) ^
        (st[i + 5] ?? 0n) ^
        (st[i + 10] ?? 0n) ^
        (st[i + 15] ?? 0n) ^
        (st[i + 20] ?? 0n);
    }
    for (let i = 0; i < 5; i += 1) {
      const t = (bc[(i + 4) % 5] ?? 0n) ^ rotl64(bc[(i + 1) % 5] ?? 0n, 1);
      for (let j = 0; j < 25; j += 5) {
        st[j + i] = (st[j + i] ?? 0n) ^ t;
      }
    }
    let t = st[1] ?? 0n;
    for (let i = 0; i < 24; i += 1) {
      const j = KECCAK_PILN[i] ?? 0;
      const next = st[j] ?? 0n;
      st[j] = rotl64(t, KECCAK_ROTC[i] ?? 0);
      t = next;
    }
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i += 1) {
        bc[i] = st[j + i] ?? 0n;
      }
      for (let i = 0; i < 5; i += 1) {
        st[j + i] = (st[j + i] ?? 0n) ^ (~(bc[(i + 1) % 5] ?? 0n) & MASK64 & (bc[(i + 2) % 5] ?? 0n));
      }
    }
    st[0] = (st[0] ?? 0n) ^ (KECCAK_RC[round] ?? 0n);
  }
}

/**
 * @param {Uint8Array} input
 * @returns {Uint8Array}
 */
export function keccak256(input) {
  const rate = 136;
  /** @type {bigint[]} */
  const st = new Array(25).fill(0n);
  const padLen = rate - (input.length % rate);
  const padded = new Uint8Array(input.length + padLen);
  padded.set(input, 0);
  padded[input.length] = (padded[input.length] ?? 0) ^ 0x01;
  padded[padded.length - 1] = (padded[padded.length - 1] ?? 0) ^ 0x80;

  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i += 1) {
      let lane = 0n;
      for (let b = 0; b < 8; b += 1) {
        lane |= BigInt(padded[off + i * 8 + b] ?? 0) << BigInt(b * 8);
      }
      st[i] = (st[i] ?? 0n) ^ lane;
    }
    keccakF1600(st);
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i += 1) {
    let lane = st[i] ?? 0n;
    for (let b = 0; b < 8; b += 1) {
      out[i * 8 + b] = Number(lane & 0xffn);
      lane >>= 8n;
    }
  }
  return out;
}

export class DecodeError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'DecodeError';
    /** @type {string} */
    this.code = code;
  }
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function bytesToHex(bytes) {
  let out = '';
  for (const b of bytes) {
    out += b.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
function isAllZero(bytes) {
  for (const b of bytes) {
    if (b !== 0) return false;
  }
  return true;
}

/**
 * @param {readonly number[]} values
 * @returns {number}
 */
function bech32Polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i += 1) {
      if ((top >>> i) & 1) {
        chk ^= GEN[i] ?? 0;
      }
    }
  }
  return chk >>> 0;
}

/**
 * @param {string} text
 * @returns {Uint8Array}
 */
function decodeBech32mPayload(text) {
  if (text.length < MIN_TEXT_LEN || text.length > MAX_TEXT_LEN) {
    throw new DecodeError(
      'ID_TEXT_LENGTH',
      `Text length must be ${String(MIN_TEXT_LEN)}..${String(MAX_TEXT_LEN)}`,
    );
  }

  let hasLower = false;
  let hasUpper = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x61 && code <= 0x7a) hasLower = true;
    else if (code >= 0x41 && code <= 0x5a) hasUpper = true;
  }
  if (hasLower && hasUpper) {
    throw new DecodeError('ID_TEXT_CASE', 'Mixed-case payment ID is forbidden');
  }

  const sep = text.lastIndexOf('1');
  if (sep < 1) {
    throw new DecodeError('ID_TEXT_HRP', 'Missing bech32m separator "1"');
  }
  const rawHrp = text.slice(0, sep);
  let lowerHrp = '';
  for (let i = 0; i < rawHrp.length; i += 1) {
    const c = rawHrp.charCodeAt(i);
    if (c >= 0x41 && c <= 0x5a) lowerHrp += String.fromCharCode(c + 32);
    else if (c >= 0x21 && c <= 0x7e) lowerHrp += rawHrp.charAt(i);
    else throw new DecodeError('ID_TEXT_HRP', 'Non-ASCII character in HRP');
  }
  if (lowerHrp !== HRP) {
    throw new DecodeError('ID_TEXT_HRP', `Expected HRP "${HRP}", got "${lowerHrp}"`);
  }

  const dataStr = text.slice(sep + 1);
  if (dataStr.length < 7) {
    throw new DecodeError('ID_TEXT_LENGTH', 'Data part shorter than checksum');
  }
  /** @type {number[]} */
  const values = [];
  for (let i = 0; i < dataStr.length; i += 1) {
    let c = dataStr.charCodeAt(i);
    if (c >= 0x41 && c <= 0x5a) c += 32;
    const v = c < 128 ? (BECH32_REV[c] ?? -1) : -1;
    if (v === -1) {
      throw new DecodeError('ID_TEXT_CHARSET', `Invalid bech32m character at index ${String(sep + 1 + i)}`);
    }
    values.push(v);
  }

  /** @type {number[]} */
  const hrpExpand = [];
  for (let i = 0; i < lowerHrp.length; i += 1) hrpExpand.push(lowerHrp.charCodeAt(i) >>> 5);
  hrpExpand.push(0);
  for (let i = 0; i < lowerHrp.length; i += 1) hrpExpand.push(lowerHrp.charCodeAt(i) & 31);

  const check = bech32Polymod([...hrpExpand, ...values]);
  if (check === BECH32_CONST) {
    throw new DecodeError('ID_TEXT_BECH32', 'Legacy Bech32 checksum constant is forbidden (must be Bech32m)');
  }
  if (check !== BECH32M_CONST) {
    throw new DecodeError('ID_TEXT_CHECKSUM', 'Bech32m checksum verification failed');
  }

  const dataWords = values.slice(0, -6);
  let acc = 0;
  let bits = 0;
  /** @type {number[]} */
  const bytes = [];
  for (const w of dataWords) {
    acc = (acc << 5) | w;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((acc >>> bits) & 0xff);
    }
  }
  if (bits >= 5 || ((acc << (8 - bits)) & 0xff) !== 0) {
    throw new DecodeError('ID_TEXT_PADDING', 'Non-zero or excess 5-to-8 bit padding');
  }
  return Uint8Array.from(bytes);
}

/**
 * @typedef {{ pos: number }} Cursor
 */

/**
 * @param {Uint8Array} buf
 * @param {Cursor} cursor
 * @returns {number}
 */
function readCanonicalLength(buf, cursor) {
  if (cursor.pos >= buf.length) throw new DecodeError('ID_TRUNCATED', 'Truncated length');
  const first = buf[cursor.pos] ?? 0;
  cursor.pos += 1;
  if (first !== 0xff) return first;
  if (cursor.pos + 2 > buf.length) throw new DecodeError('ID_TRUNCATED', 'Truncated extended length');
  const len = ((buf[cursor.pos] ?? 0) << 8) | (buf[cursor.pos + 1] ?? 0);
  cursor.pos += 2;
  if (len < 255) throw new DecodeError('ID_LENGTH', `Non-canonical extended length ${String(len)}`);
  return len;
}

/**
 * @param {Uint8Array} buf
 * @param {Cursor} cursor
 * @param {boolean} [allowEmpty]
 * @returns {Uint8Array}
 */
function readField(buf, cursor, allowEmpty = false) {
  const len = readCanonicalLength(buf, cursor);
  if (!allowEmpty && len === 0) {
    throw new DecodeError('ID_FIELD_EMPTY', 'Required variable-length field is empty');
  }
  if (cursor.pos + len > buf.length) {
    throw new DecodeError('ID_TRUNCATED', `Field truncated (need ${String(len)} bytes)`);
  }
  const slice = buf.slice(cursor.pos, cursor.pos + len);
  cursor.pos += len;
  return slice;
}

/**
 * @param {Uint8Array} bytes
 * @param {number} maxLen
 * @returns {boolean}
 */
function isMinimalPositiveUint(bytes, maxLen) {
  if (bytes.length === 0 || bytes.length > maxLen) return false;
  if (bytes[0] === 0) return false;
  return true;
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function isValidNearAccountId(text) {
  if (text.length < 2 || text.length > 64) return false;
  return /^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(text);
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function isValidSuiTypeTag(text) {
  if (text.length === 0 || text.includes(' ') || text.includes('\t')) return false;
  if (text === '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI') {
    return false;
  }
  let pos = 0;
  /** @returns {boolean} */
  function parseType() {
    for (const prim of ['bool', 'u8', 'u16', 'u32', 'u64', 'u128', 'u256', 'address', 'signer']) {
      if (text.startsWith(prim, pos)) {
        const end = pos + prim.length;
        if (end === text.length || text[end] === ',' || text[end] === '>') {
          pos = end;
          return true;
        }
      }
    }
    if (text.startsWith('vector<', pos)) {
      pos += 7;
      if (!parseType()) return false;
      if (text[pos] !== '>') return false;
      pos += 1;
      return true;
    }
    const m = /^0x[0-9a-f]{64}::[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(pos));
    if (m === null) return false;
    pos += m[0].length;
    if (text[pos] === '<') {
      pos += 1;
      if (!parseType()) return false;
      while (text[pos] === ',') {
        pos += 1;
        if (!parseType()) return false;
      }
      if (text[pos] !== '>') return false;
      pos += 1;
    }
    return true;
  }
  const structStart = /^0x[0-9a-f]{64}::/.test(text);
  return structStart && parseType() && pos === text.length;
}

/**
 * @typedef {{ readonly tag: number; readonly valueHex: string; readonly bytes: Uint8Array }} DecodedTermInternal
 */

/**
 * @param {number} family
 * @param {Uint8Array} networkRef
 * @param {Uint8Array} anchor
 * @param {Uint8Array} destination
 * @param {readonly DecodedTermInternal[]} terms
 * @returns {void}
 */
function validateFamilyRules(family, networkRef, anchor, destination, terms) {
  const assetTerm = terms.find((t) => t.tag === 0x01);
  const td = new TextDecoder('utf-8', { fatal: true });

  if (family === 1) {
    if (!isMinimalPositiveUint(networkRef, 32)) throw new DecodeError('ID_NETWORK', 'Invalid eip155 chainId');
    if (anchor.length !== 20 || isAllZero(anchor)) throw new DecodeError('ID_ANCHOR', 'Invalid eip155 anchor');
    if (destination.length !== 20 || isAllZero(destination)) throw new DecodeError('ID_DESTINATION', 'Invalid eip155 destination');
    if (assetTerm !== undefined && (assetTerm.bytes.length !== 20 || isAllZero(assetTerm.bytes))) {
      throw new DecodeError('ID_TERM_VALUE', 'Invalid eip155 asset');
    }
  } else if (family === 2) {
    if (!isMinimalPositiveUint(networkRef, 4)) throw new DecodeError('ID_NETWORK', 'Invalid tron chainId');
    if (anchor.length !== 20 || isAllZero(anchor)) throw new DecodeError('ID_ANCHOR', 'Invalid tron anchor');
    if (destination.length !== 20 || isAllZero(destination)) throw new DecodeError('ID_DESTINATION', 'Invalid tron destination');
    if (assetTerm !== undefined) {
      const b = assetTerm.bytes;
      const validTrc20 = b.length === 20 && !isAllZero(b);
      const validTrc10 = b.length >= 2 && b.length <= 9 && b[0] === 0x10 && isMinimalPositiveUint(b.slice(1), 8);
      if (!validTrc20 && !validTrc10) throw new DecodeError('ID_TERM_VALUE', 'Invalid tron asset');
    }
  } else if (family === 3) {
    if (networkRef.length !== 32 || isAllZero(networkRef)) throw new DecodeError('ID_NETWORK', 'Invalid solana genesis');
    if (anchor.length !== 32 || isAllZero(anchor)) throw new DecodeError('ID_ANCHOR', 'Invalid solana programId');
    if (destination.length !== 32 || isAllZero(destination)) throw new DecodeError('ID_DESTINATION', 'Invalid solana destination');
    if (assetTerm !== undefined) {
      const b = assetTerm.bytes;
      if (b.length !== 33 || (b[0] !== 0x00 && b[0] !== 0x01) || isAllZero(b.slice(1))) {
        throw new DecodeError('ID_TERM_VALUE', 'Invalid solana asset');
      }
    }
  } else if (family === 4) {
    if (networkRef.length !== 4) throw new DecodeError('ID_NETWORK', 'Invalid tvm networkRef');
    if (anchor.length !== 32 || isAllZero(anchor)) throw new DecodeError('ID_ANCHOR', 'Invalid tvm anchor');
    if (destination.length !== 32 || isAllZero(destination)) throw new DecodeError('ID_DESTINATION', 'Invalid tvm destination');
    if (assetTerm !== undefined && (assetTerm.bytes.length !== 32 || isAllZero(assetTerm.bytes))) {
      throw new DecodeError('ID_TERM_VALUE', 'Invalid tvm jetton master');
    }
  } else if (family === 5) {
    if (networkRef.length !== 4) throw new DecodeError('ID_NETWORK', 'Invalid sui networkRef');
    if (anchor.length !== 32 || isAllZero(anchor)) throw new DecodeError('ID_ANCHOR', 'Invalid sui registry');
    if (destination.length !== 32 || isAllZero(destination)) throw new DecodeError('ID_DESTINATION', 'Invalid sui destination');
    if (assetTerm !== undefined) {
      let coinType;
      try {
        coinType = td.decode(assetTerm.bytes);
      } catch {
        throw new DecodeError('ID_TERM_VALUE', 'Invalid UTF-8 in sui coin type');
      }
      if (!isValidSuiTypeTag(coinType)) throw new DecodeError('ID_TERM_VALUE', 'Invalid sui coin type');
    }
  } else if (family === 8) {
    let net;
    let dest;
    try {
      net = td.decode(networkRef);
      dest = td.decode(destination);
    } catch {
      throw new DecodeError('ID_NETWORK', 'Invalid UTF-8 in near field');
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(net)) throw new DecodeError('ID_NETWORK', 'Invalid near networkRef');
    if (anchor.length !== 32 || isAllZero(anchor)) throw new DecodeError('ID_ANCHOR', 'Invalid near anchor');
    if (!isValidNearAccountId(dest)) throw new DecodeError('ID_DESTINATION', 'Invalid near destination');
    if (assetTerm !== undefined) {
      let ft;
      try {
        ft = td.decode(assetTerm.bytes);
      } catch {
        throw new DecodeError('ID_TERM_VALUE', 'Invalid UTF-8 in near asset');
      }
      if (!isValidNearAccountId(ft)) throw new DecodeError('ID_TERM_VALUE', 'Invalid near asset account');
    }
  }
}

/**
 * @typedef {{
 *   readonly format: number;
 *   readonly family: number;
 *   readonly familyName: string;
 *   readonly scheme: number;
 *   readonly networkRef: string;
 *   readonly anchor: string;
 *   readonly destination: string;
 *   readonly nonce: string;
 *   readonly terms: ReadonlyArray<{ readonly tag: number; readonly value: string }>;
 *   readonly payloadHex: string;
 *   readonly digest: string;
 *   readonly paymentRef: string;
 * }} DecodedPaymentId
 */

/**
 * @param {Uint8Array} payload
 * @returns {DecodedPaymentId}
 */
export function decodePayload(payload) {
  if (payload.length > MAX_PAYLOAD_BYTES) {
    throw new DecodeError(
      'ID_TOO_LONG',
      `Payload length ${String(payload.length)} exceeds ${String(MAX_PAYLOAD_BYTES)}`,
    );
  }
  const cursor = { pos: 0 };
  if (payload.length < 3) throw new DecodeError('ID_TRUNCATED', 'Payload shorter than header');

  const format = payload[cursor.pos] ?? 0;
  cursor.pos += 1;
  if (format !== 0x02) throw new DecodeError('ID_FORMAT', `Unsupported format 0x${format.toString(16)}`);

  let family = payload[cursor.pos] ?? 0;
  cursor.pos += 1;
  if (family === 0x00) throw new DecodeError('ID_FAMILY', 'Family code 0 is reserved');
  if (family === 0xff) {
    if (cursor.pos + 2 > payload.length) throw new DecodeError('ID_TRUNCATED', 'Truncated extended family');
    family = ((payload[cursor.pos] ?? 0) << 8) | (payload[cursor.pos + 1] ?? 0);
    cursor.pos += 2;
    if (family <= 0xfe) throw new DecodeError('ID_FAMILY', `Non-canonical extended family ${String(family)}`);
  }

  const scheme = payload[cursor.pos] ?? 0;
  cursor.pos += 1;
  if (scheme === 0) throw new DecodeError('ID_SCHEME', 'Scheme byte 0 is reserved');

  const networkRef = readField(payload, cursor);
  const anchor = readField(payload, cursor);
  const destination = readField(payload, cursor);

  if (cursor.pos + 16 > payload.length) throw new DecodeError('ID_TRUNCATED', 'Truncated 16-byte nonce');
  const nonce = payload.slice(cursor.pos, cursor.pos + 16);
  cursor.pos += 16;

  /** @type {DecodedTermInternal[]} */
  const terms = [];
  let prevTag = 0;
  while (cursor.pos < payload.length) {
    const tag = payload[cursor.pos] ?? 0;
    cursor.pos += 1;
    if (tag === 0 || tag <= prevTag) {
      throw new DecodeError('ID_TERM_ORDER', `Term tags must be strictly ascending non-zero (got ${String(tag)})`);
    }
    prevTag = tag;
    const len = readCanonicalLength(payload, cursor);
    if (cursor.pos + len > payload.length) throw new DecodeError('ID_TRUNCATED', 'Truncated term value');
    const bytes = payload.slice(cursor.pos, cursor.pos + len);
    cursor.pos += len;

    if (tag === 0x01 && bytes.length === 0) {
      throw new DecodeError('ID_TERM_VALUE', 'Empty asset term');
    }
    if (tag === 0x02 && !isMinimalPositiveUint(bytes, 32)) {
      throw new DecodeError('ID_TERM_VALUE', 'Invalid amount term');
    }
    if (tag === 0x03 && !isMinimalPositiveUint(bytes, 8)) {
      throw new DecodeError('ID_TERM_VALUE', 'Invalid quote_expiry term');
    }
    terms.push({ tag, valueHex: `0x${bytesToHex(bytes)}`, bytes });
  }

  validateFamilyRules(family, networkRef, anchor, destination, terms);

  const digestBytes = keccak256(payload);
  let top56 = 0n;
  for (let i = 0; i < 7; i += 1) {
    top56 = (top56 << 8n) | BigInt(digestBytes[i] ?? 0);
  }
  const top50 = top56 >> 6n;
  let refChars = '';
  for (let i = 9; i >= 0; i -= 1) {
    refChars += CROCKFORD.charAt(Number((top50 >> BigInt(i * 5)) & 0x1fn));
  }
  const paymentRef = `${refChars.slice(0, 5)}-${refChars.slice(5, 10)}`;

  return {
    format,
    family,
    familyName: FAMILY_NAMES.get(family) ?? `unknown(${String(family)})`,
    scheme,
    networkRef: `0x${bytesToHex(networkRef)}`,
    anchor: `0x${bytesToHex(anchor)}`,
    destination: `0x${bytesToHex(destination)}`,
    nonce: `0x${bytesToHex(nonce)}`,
    terms: terms.map((t) => ({ tag: t.tag, value: t.valueHex })),
    payloadHex: `0x${bytesToHex(payload)}`,
    digest: `0x${bytesToHex(digestBytes)}`,
    paymentRef,
  };
}

/**
 * @param {string} text
 * @returns {DecodedPaymentId}
 */
export function decodePaymentId(text) {
  return decodePayload(decodeBech32mPayload(text));
}

function runCli() {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    console.error(`zkpay decode.mjs requires Node.js >= ${String(MIN_NODE_MAJOR)} (found ${process.versions.node})`);
    process.exit(2);
  }
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const idArg = args.find((a) => !a.startsWith('-'));
  if (idArg === undefined) {
    console.error('Usage: node decode.mjs <zkpay1...> [--json]');
    process.exit(2);
  }
  try {
    const out = decodePaymentId(idArg);
    if (asJson) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`Family:       ${out.familyName} (${String(out.family)})`);
      console.log(`Scheme:       ${out.familyName}/${String(out.scheme)}`);
      console.log(`Network Ref:  ${out.networkRef}`);
      console.log(`Anchor:       ${out.anchor}`);
      console.log(`Destination:  ${out.destination}`);
      console.log(`Nonce:        ${out.nonce}`);
      console.log(`Digest:       ${out.digest}`);
      console.log(`Payment Ref:  ${out.paymentRef}`);
      if (out.terms.length > 0) {
        console.log('Terms:');
        for (const t of out.terms) {
          console.log(`  0x${t.tag.toString(16).padStart(2, '0')}: ${t.value}`);
        }
      }
    }
  } catch (err) {
    if (err instanceof DecodeError) {
      console.error(`${err.code}: ${err.message}`);
      process.exit(1);
    }
    throw err;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
