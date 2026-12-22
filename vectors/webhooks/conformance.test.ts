import { Ajv2020 } from 'ajv/dist/2020.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.join(THIS_DIR, 'schema.json');
const VECTORS_PATH = path.join(THIS_DIR, 'conformance.json');

interface ConformanceDoc {
  readonly fileVersion: number;
  readonly cases: ReadonlyArray<{ readonly name: string }>;
}

describe('webhook conformance vectors schema and coverage (WH-06)', () => {
  it('validates conformance.json strictly against schema.json', () => {
    const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8')) as object;
    const doc = JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8')) as ConformanceDoc;
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    const validate = ajv.compile(schema);
    const ok = validate(doc);
    expect(validate.errors, JSON.stringify(validate.errors)).toBeNull();
    expect(ok).toBe(true);
    expect(doc.fileVersion).toBe(1);
  });

  it('includes every mandatory WH-06 positive and negative case', () => {
    const doc = JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8')) as ConformanceDoc;
    const names = new Set(doc.cases.map((c) => c.name));
    for (const required of [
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
    ]) {
      expect(names.has(required), `missing required WH-06 vector: ${required}`).toBe(true);
    }
  });
});
