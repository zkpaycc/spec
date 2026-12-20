export const MIN_NODE_MAJOR = 26;

export function assertSupportedNodeVersion(version: string = process.versions.node): void {
  const majorStr = version.split('.')[0];
  const major = majorStr !== undefined ? Number.parseInt(majorStr, 10) : Number.NaN;
  if (!Number.isInteger(major) || major < MIN_NODE_MAJOR) {
    throw new Error(
      `zkpay recovery tools require Node.js >= ${String(MIN_NODE_MAJOR)} (found ${version})`,
    );
  }
}
