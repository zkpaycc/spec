import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DecodeError, decodePaymentId } from '../recovery/decode.mjs';

interface ValidCase {
  readonly name: string;
  readonly id: string;
  readonly digest: string;
  readonly paymentRef: string;
  readonly payable: boolean;
  readonly fields: Readonly<Record<DecodedField, string>> & {
    readonly family: number;
    readonly scheme: number;
    readonly terms: readonly { readonly tag: number; readonly value: string }[];
  };
}

interface RejectCase {
  readonly name: string;
  readonly id?: string;
  readonly expect: { readonly code: string };
}

type DecodedField = 'networkRef' | 'anchor' | 'destination' | 'nonce';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'recovery', 'decode.mjs');

function readCases(file: string): unknown {
  const raw = readFileSync(path.join(REPO_ROOT, 'vectors', 'format', file), 'utf8');
  return (JSON.parse(raw) as { readonly cases: unknown }).cases;
}

const validCases = readCases('valid.json') as readonly ValidCase[];
const rejectCases = ['reject-text.json', 'reject-payload.json', 'reject-family.json']
  .flatMap((file) => readCases(file) as readonly RejectCase[])
  .flatMap(({ name, id, expect: { code } }) => (id === undefined ? [] : [{ name, id, code }]));

function runScript(...args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

describe('recovery/decode.mjs', () => {
  it('imports nothing but Node built-ins', () => {
    const source = readFileSync(SCRIPT, 'utf8');
    const modules = [...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map(([, name]) => name);

    expect(modules).not.toEqual([]);
    expect(modules.filter((name) => name?.startsWith('node:') !== true)).toEqual([]);
  });

  it.each(validCases)('decodes $name', ({ id, fields, digest, paymentRef, payable }) => {
    expect(decodePaymentId(id)).toMatchObject({
      family: fields.family,
      scheme: fields.scheme,
      networkRef: `0x${fields.networkRef}`,
      anchor: `0x${fields.anchor}`,
      destination: `0x${fields.destination}`,
      nonce: `0x${fields.nonce}`,
      terms: fields.terms.map(({ tag, value }) => ({ tag, value: `0x${value}` })),
      digest: `0x${digest}`,
      paymentRef,
      payable,
    });
  });

  it.each(rejectCases)('rejects $name with $code', ({ id, code }) => {
    expect(() => decodePaymentId(id)).toThrow(DecodeError);
    expect(() => decodePaymentId(id)).toThrow(expect.objectContaining({ code }) as Error);
  });

  it('prints the digest and payment ref when run as a command', () => {
    const [sample] = validCases;
    const { status, stdout } = runScript(sample?.id ?? '');

    expect(status).toBe(0);
    expect(stdout).toContain(`0x${sample?.digest ?? 'missing'}`);
    expect(stdout).toContain(sample?.paymentRef ?? 'missing');
  });

  it('exits with the error code of a rejected id', () => {
    const [sample] = rejectCases;
    const { status, stderr } = runScript(sample?.id ?? '', '--json');

    expect(status).toBe(1);
    expect(stderr).toMatch(new RegExp(`^${sample?.code ?? 'missing'}:`));
  });
});
