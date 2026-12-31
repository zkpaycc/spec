export function describeValue(value: unknown): string {
  return value === undefined ? 'nothing' : JSON.stringify(value);
}
