import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askEndpoints } from './json-rpc.ts';

const FIRST = 'https://first.invalid/v1/secret-key';
const SECOND = 'https://second.invalid';

describe('askEndpoints', () => {
  let answers: Record<string, () => Response>;
  let asked: string[];

  const result = (value: unknown) => () => Response.json({ jsonrpc: '2.0', id: 1, result: value });
  const ask = (): Promise<unknown> =>
    askEndpoints([FIRST, SECOND], 'eth_getTransactionReceipt', ['0x01']);

  beforeEach(() => {
    asked = [];
    vi.stubGlobal('fetch', (url: string) => {
      asked.push(url);
      return Promise.resolve(answers[url]?.());
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stops at the first endpoint that has the answer', async () => {
    answers = { [FIRST]: result('receipt'), [SECOND]: result('other') };

    await expect(ask()).resolves.toBe('receipt');
    expect(asked).toEqual([FIRST]);
  });

  it.each([
    ['does not have it', result(null)],
    ['refuses the request', () => new Response('', { status: 429 })],
    ['returns an RPC error', () => Response.json({ error: { message: 'usage limit' } })],
  ])('asks the next endpoint when the first %s', async (_case, first) => {
    answers = { [FIRST]: first, [SECOND]: result('receipt') };

    await expect(ask()).resolves.toBe('receipt');
  });

  it('returns null when no endpoint has it', async () => {
    answers = { [FIRST]: result(null), [SECOND]: result(null) };

    await expect(ask()).resolves.toBeNull();
  });

  it.each([
    ['refuses the request', () => new Response('', { status: 503 }), 'HTTP 503'],
    [
      'returns an RPC error next to a null result',
      () => Response.json({ error: { message: 'usage limit' }, result: null }),
      'usage limit',
    ],
    ['leaves out the result', () => Response.json({ jsonrpc: '2.0', id: 1 }), 'no result'],
  ])('fails instead of returning null when one endpoint %s', async (_case, first, reason) => {
    answers = { [FIRST]: first, [SECOND]: result(null) };

    await expect(ask()).rejects.toThrow(`https://first.invalid: ${reason}`);
  });

  it('keeps the path of an endpoint out of its errors', async () => {
    answers = { [FIRST]: () => new Response('', { status: 503 }), [SECOND]: result(null) };

    await expect(ask()).rejects.not.toThrow('secret-key');
  });
});
