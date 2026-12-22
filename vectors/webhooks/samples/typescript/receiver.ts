import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

const DOMAIN_TYPEHASH = keccak_256(
  TEXT_ENCODER.encode('EIP712Domain(string name,string version)'),
);
const WEBHOOK_TYPEHASH = keccak_256(
  TEXT_ENCODER.encode('Webhook(string id,uint64 timestamp,bytes32 bodyHash)'),
);
const TIMESTAMP_RE = /^[0-9]{1,12}$/;
const SIG_HEX_RE = /^0x([0-9a-fA-F]{130})$/;
const SECP256K1_HALF_N =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export type WebhookErrorCode =
  | 'missing_header'
  | 'stale_timestamp'
  | 'bad_signature'
  | 'id_mismatch';

export class WebhookVerificationError extends Error {
  readonly code: WebhookErrorCode;

  constructor(code: WebhookErrorCode, message?: string) {
    super(message ?? `zkpay webhook rejected: ${code}`);
    this.name = 'WebhookVerificationError';
    this.code = code;
  }
}

export interface ZkpayPaymentEventData {
  readonly id: string;
  readonly network: string;
  readonly asset: string;
  readonly amount: string | null;
  readonly status: string;
  readonly sequence: number;
}

export interface ZkpayEvent {
  readonly object: 'event';
  readonly id: string;
  readonly type: string;
  readonly version: number;
  readonly created_at: string;
  readonly data: {
    readonly payment?: ZkpayPaymentEventData;
    readonly merchant_id?: string;
    readonly [key: string]: unknown;
  };
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function encodeUint256Be(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = value;
  for (let i = 31; i >= 0; i -= 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function toEip55Address(addrBytes: Uint8Array): string {
  const lower = bytesToHex(addrBytes);
  const hashHex = bytesToHex(keccak_256(TEXT_ENCODER.encode(lower)));
  let out = '0x';
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower.charAt(i);
    const nib = Number.parseInt(hashHex.charAt(i), 16);
    out += nib >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

function computeDigest(
  id: string,
  timestamp: bigint,
  rawBody: Uint8Array,
  domainName = 'zkpay-webhook',
  domainVersion = '1',
): Uint8Array {
  const domainSeparator = keccak_256(
    concatBytes(
      DOMAIN_TYPEHASH,
      keccak_256(TEXT_ENCODER.encode(domainName)),
      keccak_256(TEXT_ENCODER.encode(domainVersion)),
    ),
  );
  const bodyHash = keccak_256(rawBody);
  const structHash = keccak_256(
    concatBytes(
      WEBHOOK_TYPEHASH,
      keccak_256(TEXT_ENCODER.encode(id)),
      encodeUint256Be(timestamp),
      bodyHash,
    ),
  );
  return keccak_256(concatBytes(new Uint8Array([0x19, 0x01]), domainSeparator, structHash));
}

function recoverSigner(digest: Uint8Array, sigHex: string): string | null {
  const match = SIG_HEX_RE.exec(sigHex);
  if (match?.[1] === undefined) return null;
  const raw = hexToBytes(match[1]);
  const s = BigInt(`0x${bytesToHex(raw.subarray(32, 64))}`);
  const v = raw[64];
  if ((v !== 27 && v !== 28) || s === 0n || s > SECP256K1_HALF_N) {
    return null;
  }
  try {
    const recoveredBytes = new Uint8Array(65);
    recoveredBytes[0] = v - 27;
    recoveredBytes.set(raw.subarray(0, 64), 1);
    const pubCompressed = secp256k1.recoverPublicKey(recoveredBytes, digest, { prehash: false });
    const uncompressed = secp256k1.Point.fromBytes(pubCompressed).toBytes(false);
    return toEip55Address(keccak_256(uncompressed.subarray(1)).subarray(12));
  } catch {
    return null;
  }
}

export interface VerifyOptions {
  readonly nowSeconds?: number;
  readonly toleranceSeconds?: number;
  readonly domainName?: string;
}

export function verifyZkpayWebhook(
  rawBody: Uint8Array,
  headers: Readonly<Record<string, string | undefined>>,
  trustedSigners: readonly string[],
  options: VerifyOptions = {},
): { readonly event: ZkpayEvent; readonly signer: string } {
  const lowered = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) lowered.set(k.toLowerCase(), v.trim());
  }
  const id = lowered.get('webhook-id') ?? '';
  const tsRaw = lowered.get('webhook-timestamp') ?? '';
  const sigHeader = lowered.get('webhook-signature') ?? '';

  if (id.length === 0 || !TIMESTAMP_RE.test(tsRaw) || sigHeader.length === 0) {
    throw new WebhookVerificationError('missing_header');
  }

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? 300;
  const ts = Number(tsRaw);
  if (!Number.isSafeInteger(ts) || Math.abs(now - ts) > tolerance) {
    throw new WebhookVerificationError('stale_timestamp');
  }

  const digest = computeDigest(id, BigInt(tsRaw), rawBody, options.domainName);
  const trusted = new Set(trustedSigners.map((s) => s.toLowerCase()));
  let matchedSigner: string | null = null;
  for (const entry of sigHeader.split(/\s+/)) {
    const parts = entry.split(',');
    if (parts.length !== 3 || parts[0] !== 'eip712v1' || parts[2] === undefined) continue;
    const signer = recoverSigner(digest, parts[2]);
    if (signer !== null && trusted.has(signer.toLowerCase())) {
      matchedSigner = signer;
      break;
    }
  }
  if (matchedSigner === null) {
    throw new WebhookVerificationError('bad_signature');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(TEXT_DECODER.decode(rawBody)) as unknown;
  } catch {
    throw new WebhookVerificationError('id_mismatch');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new WebhookVerificationError('id_mismatch');
  }
  const event = parsed as ZkpayEvent;
  if (event.id !== id) {
    throw new WebhookVerificationError('id_mismatch');
  }
  return { event, signer: matchedSigner };
}

export interface OrderRecord {
  readonly orderId: string;
  readonly paymentId: string;
  readonly network: string;
  readonly asset: string;
  readonly amount: string;
  status: string;
  lastSequence: number;
  flaggedForReview: boolean;
}

export interface ReceiverStore {
  readonly ordersByPaymentId: Map<string, OrderRecord>;
  readonly processedEvents: Set<string>;
  readonly appliedDeliveries: Array<{ readonly eventId: string; readonly orderId: string; readonly sequence: number }>;
}

export async function handleWebhookRequest(
  rawBody: Uint8Array,
  headers: Readonly<Record<string, string | undefined>>,
  store: ReceiverStore,
  trustedSigners: readonly string[],
  merchantId: string,
  options: VerifyOptions = {},
): Promise<number> {
  let event: ZkpayEvent;
  try {
    ({ event } = verifyZkpayWebhook(rawBody, headers, trustedSigners, options));
  } catch {
    return 401;
  }

  if (event.type === 'webhook.ping' || event.type.startsWith('destination.')) {
    return event.data.merchant_id === merchantId ? 204 : 400;
  }
  if (!event.type.startsWith('payment.') || event.type === 'payment.seen') {
    return 204;
  }

  const payment = event.data.payment;
  if (payment === undefined) return 400;

  const order = store.ordersByPaymentId.get(payment.id);
  if (order === undefined) return 400;

  if (
    payment.network !== order.network ||
    payment.asset !== order.asset ||
    payment.amount !== order.amount
  ) {
    order.flaggedForReview = true;
    return 204;
  }

  if (store.processedEvents.has(event.id)) {
    return 204;
  }
  store.processedEvents.add(event.id);

  await Promise.resolve();
  if (payment.sequence >= order.lastSequence) {
    order.lastSequence = payment.sequence;
    order.status = payment.status;
    store.appliedDeliveries.push({
      eventId: event.id,
      orderId: order.orderId,
      sequence: payment.sequence,
    });
  }
  return 204;
}
