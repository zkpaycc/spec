async function askEndpoint(url: string, method: string, params: readonly unknown[]): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
  const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (body.error !== undefined) throw new Error(body.error.message ?? 'unknown RPC error');
  if (body.result === undefined) throw new Error('no result');
  return body.result;
}

/** Returns `null` only when every endpoint says so, because a public node can miss a transaction that exists. */
export async function askEndpoints<T>(
  urls: readonly string[],
  method: string,
  params: readonly unknown[] = [],
): Promise<T> {
  const failures: string[] = [];
  for (const url of urls) {
    try {
      const result = await askEndpoint(url, method, params);
      if (result !== null) return result as T;
    } catch (err) {
      failures.push(`${new URL(url).origin}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failures.length > 0) throw new Error(`${method} got no answer (${failures.join('; ')})`);
  return null as T;
}
