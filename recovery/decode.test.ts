import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface ValidVector {
  readonly name: string;
  readonly id: string;
  readonly digest: string;
  readonly paymentRef: string;
  readonly fields: {
    readonly family: number;
    readonly scheme: number;
    readonly networkRef: string;
    readonly anchor: string;
    readonly destination: string;
    readonly nonce: string;
  };
}

interface RejectVector {
  readonly name: string;
  readonly id?: string;
  readonly expect: { readonly code: string; readonly rule: string };
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..');
const DECODE_SCRIPT = path.join(THIS_DIR, 'tools', 'decode.mjs');
const FORMAT_DIR = path.join(REPO_ROOT, 'vectors', 'format');

function runDecode(args: readonly string[]): {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  const res = spawnSync(process.execPath, [DECODE_SCRIPT, ...args], { encoding: 'utf8' });
  return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr };
}

describe('recovery/tools/decode.mjs zero-dependency conformance (CON-05)', () => {
  it('imports zero external packages (node:* builtins only)', () => {
    const src = fs.readFileSync(DECODE_SCRIPT, 'utf8');
    const imports = [...src.matchAll(/^\s*import\s+.*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    for (const mod of imports) {
      expect(mod).toMatch(/^node:/);
    }
  });

  it('decodes every ID-06 valid.json vector with exact fields, digest, and paymentRef', () => {
    const doc = JSON.parse(fs.readFileSync(path.join(FORMAT_DIR, 'valid.json'), 'utf8')) as {
      readonly cases: readonly ValidVector[];
    };
    for (const c of doc.cases) {
      const res = runDecode([c.id, '--json']);
      expect(res.status, `${c.name}: ${res.stderr}`).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        readonly family: number;
        readonly scheme: number;
        readonly networkRef: string;
        readonly anchor: string;
        readonly destination: string;
        readonly nonce: string;
        readonly digest: string;
        readonly paymentRef: string;
      };
      expect(parsed.family, c.name).toBe(c.fields.family);
      expect(parsed.scheme, c.name).toBe(c.fields.scheme);
      expect(parsed.networkRef, c.name).toBe(`0x${c.fields.networkRef}`);
      expect(parsed.anchor, c.name).toBe(`0x${c.fields.anchor}`);
      expect(parsed.destination, c.name).toBe(`0x${c.fields.destination}`);
      expect(parsed.nonce, c.name).toBe(`0x${c.fields.nonce}`);
      expect(parsed.digest, c.name).toBe(`0x${c.digest}`);
      expect(parsed.paymentRef, c.name).toBe(c.paymentRef);
    }

    const first = doc.cases[0];
    expect(first).toBeDefined();
    if (first !== undefined) {
      const textRes = runDecode([first.id]);
      expect(textRes.status).toBe(0);
      expect(textRes.stdout).toContain(`Digest:       0x${first.digest}`);
      expect(textRes.stdout).toContain(`Payment Ref:  ${first.paymentRef}`);
    }
  });

  it('rejects a single-character mistype on a valid vector with ID_TEXT_CHECKSUM', () => {
    const doc = JSON.parse(fs.readFileSync(path.join(FORMAT_DIR, 'valid.json'), 'utf8')) as {
      readonly cases: readonly ValidVector[];
    };
    const sample = doc.cases[0];
    expect(sample).toBeDefined();
    if (sample === undefined) return;
    const last = sample.id.at(-1);
    const flipped = `${sample.id.slice(0, -1)}${last === 'q' ? 'p' : 'q'}`;
    const res = runDecode([flipped, '--json']);
    expect(res.status).toBe(1);
    expect(res.stderr.trim()).toMatch(/^ID_TEXT_CHECKSUM:/);
  });

  it('rejects every ID-06 reject-text, reject-payload, and reject-family vector with exact error code', () => {
    for (const file of ['reject-text.json', 'reject-payload.json', 'reject-family.json']) {
      const doc = JSON.parse(fs.readFileSync(path.join(FORMAT_DIR, file), 'utf8')) as {
        readonly cases: readonly RejectVector[];
      };
      for (const c of doc.cases) {
        if (c.id === undefined) continue;
        const res = runDecode([c.id, '--json']);
        expect(res.status, `${file}/${c.name} should exit non-zero`).toBe(1);
        expect(res.stderr.trim(), `${file}/${c.name}`).toMatch(new RegExp(`^${c.expect.code}:`));
      }
    }
  });
});
