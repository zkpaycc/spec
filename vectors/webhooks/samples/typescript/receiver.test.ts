import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  WebhookVerificationError,
  handleWebhookRequest,
  verifyZkpayWebhook,
  type OrderRecord,
  type ReceiverStore,
} from './receiver.ts';

interface VectorCase {
  readonly name: string;
  readonly rawBody: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signers: readonly string[];
  readonly nowSeconds: number;
  readonly expectedPaymentId: string;
  readonly expect:
    | { readonly valid: true; readonly signer: string }
    | { readonly valid: false; readonly code: string };
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const VECTORS_PATH = path.resolve(THIS_DIR, '..', '..', 'conformance.json');
const TEXT_ENCODER = new TextEncoder();

function loadCases(): readonly VectorCase[] {
  const doc = JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8')) as {
    readonly cases: readonly VectorCase[];
  };
  return doc.cases;
}

describe('TypeScript webhook receiver sample (WH-06)', () => {
  it('passes all 13 WH-06 conformance vectors', () => {
    for (const c of loadCases()) {
      const rawBody = TEXT_ENCODER.encode(c.rawBody);
      if (c.expect.valid) {
        const verified = verifyZkpayWebhook(rawBody, c.headers, c.signers, {
          nowSeconds: c.nowSeconds,
        });
        expect(verified.signer, c.name).toBe(c.expect.signer);
        expect(verified.event.id, c.name).toBe(c.headers['webhook-id']);
      } else {
        let caught: unknown;
        try {
          verifyZkpayWebhook(rawBody, c.headers, c.signers, { nowSeconds: c.nowSeconds });
        } catch (err) {
          caught = err;
        }
        expect(caught, c.name).toBeInstanceOf(WebhookVerificationError);
        expect((caught as WebhookVerificationError).code, c.name).toBe(c.expect.code);
      }
    }
  });

  it('fails every valid vector when one byte of the EIP-712 domain name changes', () => {
    const validCases = loadCases().filter((c) => c.expect.valid);
    expect(validCases.length).toBeGreaterThan(0);
    for (const c of validCases) {
      let caught: unknown;
      try {
        verifyZkpayWebhook(TEXT_ENCODER.encode(c.rawBody), c.headers, c.signers, {
          nowSeconds: c.nowSeconds,
          domainName: 'zkpay-webhooj',
        });
      } catch (err) {
        caught = err;
      }
      expect(caught, c.name).toBeInstanceOf(WebhookVerificationError);
      expect((caught as WebhookVerificationError).code, c.name).toBe('bad_signature');
    }
  });

  it('deduplicates 10 concurrent deliveries into 1 stored row and returns 400 for unknown payment IDs', async () => {
    const valid = loadCases().find((c) => c.name === 'valid-payment-confirmed');
    expect(valid).toBeDefined();
    if (valid === undefined) return;
    const rawBody = TEXT_ENCODER.encode(valid.rawBody);

    const unknownStore: ReceiverStore = {
      ordersByPaymentId: new Map(),
      processedEvents: new Set(),
      appliedDeliveries: [],
    };
    const unknownStatus = await handleWebhookRequest(
      rawBody,
      valid.headers,
      unknownStore,
      valid.signers,
      'mer_test',
      { nowSeconds: valid.nowSeconds },
    );
    expect(unknownStatus).toBe(400);
    expect(unknownStore.appliedDeliveries).toHaveLength(0);
    expect(unknownStore.processedEvents.size).toBe(0);

    const order: OrderRecord = {
      orderId: 'ord_4411',
      paymentId: valid.expectedPaymentId,
      network: 'eip155:8453',
      asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      amount: '100000000',
      status: 'waiting',
      lastSequence: 0,
      flaggedForReview: false,
    };
    const store: ReceiverStore = {
      ordersByPaymentId: new Map([[order.paymentId, order]]),
      processedEvents: new Set(),
      appliedDeliveries: [],
    };

    const statuses = await Promise.all(
      Array.from({ length: 10 }, () =>
        handleWebhookRequest(rawBody, valid.headers, store, valid.signers, 'mer_test', {
          nowSeconds: valid.nowSeconds,
        }),
      ),
    );
    expect(statuses).toEqual(Array(10).fill(204));
    expect(store.appliedDeliveries).toHaveLength(1);
    expect(order.status).toBe('paid');
    expect(order.lastSequence).toBe(3);
  });
});
