import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';

interface WebhookCase {
  readonly name: string;
  readonly rawBody: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signers: readonly string[];
  readonly nowSeconds: number;
  readonly expect: { readonly valid: boolean; readonly signer?: string; readonly code?: string };
}

interface WebhookVectors {
  readonly domainSeparator: string;
  readonly webhookTypeHash: string;
  readonly cases: readonly WebhookCase[];
}

const WEBHOOKS_DIR = path.resolve(import.meta.dirname, '..', 'vectors', 'webhooks');
const MAX_CLOCK_SKEW_SECONDS = 300;

const REQUIRED_CASES = [
  'valid-payment-confirmed',
  'valid-two-keys-rotation',
  'valid-unknown-scheme-before-valid',
  'reject-tampered-body',
  'reject-reserialized-pretty-printed',
  'reject-reserialized-integer-keys',
  'reject-stale-timestamp-past',
  'reject-stale-timestamp-future',
  'reject-wrong-signer',
  'reject-missing-header',
  'reject-unknown-scheme-only',
  'reject-webhook-id-mismatch',
  'reject-high-s-signature',
];

function readJson(file: string): object {
  return JSON.parse(readFileSync(path.join(WEBHOOKS_DIR, file), 'utf8')) as object;
}

function hashText(text: string): Uint8Array {
  return keccak_256(utf8ToBytes(text));
}

function encodeUint256(value: number): Uint8Array {
  return hexToBytes(value.toString(16).padStart(64, '0'));
}

const DOMAIN_SEPARATOR = keccak_256(
  concatBytes(
    hashText('EIP712Domain(string name,string version)'),
    hashText('zkpay-webhook'),
    hashText('1'),
  ),
);
const WEBHOOK_TYPE_HASH = hashText('Webhook(string id,uint64 timestamp,bytes32 bodyHash)');

function digestOf(id: string, timestamp: number, rawBody: string): Uint8Array {
  const struct = [WEBHOOK_TYPE_HASH, hashText(id), encodeUint256(timestamp), hashText(rawBody)];
  const structHash = keccak_256(concatBytes(...struct));
  return keccak_256(concatBytes(Uint8Array.of(0x19, 0x01), DOMAIN_SEPARATOR, structHash));
}

function recoverSigner(digest: Uint8Array, signatureHex: string): string | null {
  const bytes = hexToBytes(signatureHex.replace(/^0x/, ''));
  const recoveryId = (bytes[64] ?? 0) - 27;
  const signature = secp256k1.Signature.fromBytes(bytes.slice(0, 64)).addRecoveryBit(recoveryId);
  if (signature.hasHighS()) return null;
  const publicKey = signature.recoverPublicKey(digest).toBytes(false);
  return `0x${bytesToHex(keccak_256(publicKey.slice(1)).slice(-20))}`;
}

function verifyDelivery({ headers, rawBody, signers, nowSeconds }: WebhookCase): object {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signatures = headers['webhook-signature'];
  if (!id || !timestamp || !signatures) return { valid: false, code: 'missing_header' };
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_CLOCK_SKEW_SECONDS) {
    return { valid: false, code: 'stale_timestamp' };
  }

  const digest = digestOf(id, Number(timestamp), rawBody);
  const signer = signatures
    .split(' ')
    .map((entry) => entry.split(','))
    .filter(([scheme]) => scheme === 'eip712v1')
    .map(([, , signature = '']) => recoverSigner(digest, signature))
    .flatMap((address) => signers.filter((pinned) => pinned.toLowerCase() === address))[0];
  if (signer === undefined) return { valid: false, code: 'bad_signature' };

  const event = JSON.parse(rawBody) as { readonly id: string };
  return event.id === id ? { valid: true, signer } : { valid: false, code: 'id_mismatch' };
}

describe('webhook vectors', () => {
  const vectors = readJson('conformance.json') as WebhookVectors;

  it('match their schema', () => {
    const validate = new Ajv2020({ allErrors: true, strict: true }).compile(readJson('schema.json'));

    validate(vectors);

    expect(validate.errors).toBeNull();
  });

  it('cover every way a delivery can pass or fail', () => {
    expect(vectors.cases.map(({ name }) => name)).toEqual(expect.arrayContaining(REQUIRED_CASES));
  });

  it('name the domain separator and type hash of the signature', () => {
    expect(vectors.domainSeparator).toBe(`0x${bytesToHex(DOMAIN_SEPARATOR)}`);
    expect(vectors.webhookTypeHash).toBe(`0x${bytesToHex(WEBHOOK_TYPE_HASH)}`);
  });

  it.each(vectors.cases)('$name gives the recorded result', (webhookCase) => {
    expect(verifyDelivery(webhookCase)).toEqual(webhookCase.expect);
  });
});
