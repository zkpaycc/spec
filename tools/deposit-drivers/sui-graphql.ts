export async function graphql<T>(
  url: string,
  query: string,
  variables: Readonly<Record<string, unknown>> = {},
): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`HTTP ${String(res.status)} on GraphQL (${url})`);
  const body = (await res.json()) as { data?: T; errors?: readonly { message?: string }[] };
  if (body.errors !== undefined && body.errors.length > 0) {
    throw new Error(body.errors.map((e) => e.message ?? 'GraphQL error').join('; '));
  }
  if (body.data === undefined) throw new Error('Empty GraphQL data');
  return body.data;
}
