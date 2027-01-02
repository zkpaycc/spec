import { readFileSync } from 'node:fs';
import path from 'node:path';

export interface RawChainFinality {
  readonly kind: string;
  readonly value: string | number | null;
  readonly reorgWindow: number | string;
  readonly blockTimeMs?: number;
  readonly estimatedSeconds?: number;
  readonly source?: string;
  readonly [key: string]: unknown;
}

export interface RawRegistryConfig {
  readonly chains: readonly {
    readonly id: string;
    readonly family: string;
    readonly finality: RawChainFinality;
    readonly fees?: Readonly<Record<string, unknown>>;
    readonly networks: readonly (Readonly<Record<string, unknown>> & {
      readonly caip2: string;
      readonly slug: string;
      readonly networkRef: string;
      readonly finality?: Readonly<Partial<RawChainFinality>>;
      readonly fees?: Readonly<Record<string, unknown>>;
      readonly sources?: Readonly<Record<string, unknown>>;
      readonly deployments: readonly Readonly<Record<string, unknown>>[];
      readonly assets: readonly Readonly<Record<string, unknown>>[];
    })[];
  }[];
  readonly webhookSigners: readonly Readonly<Record<string, unknown>>[];
}

export interface SourcedEntry<T> {
  readonly pointer: string;
  readonly data: T;
}

export interface LoadedRegistryConfig {
  readonly raw: RawRegistryConfig;
  readonly networks: readonly SourcedEntry<Record<string, unknown> & { caip2: string; family: string; networkRef: string; slug: string }>[];
  readonly assets: readonly SourcedEntry<Record<string, unknown> & { id: string; network: string }>[];
  readonly schemeDeployments: readonly SourcedEntry<Record<string, unknown> & { caip2: string; scheme: string; status: string }>[];
  readonly webhookSigners: readonly SourcedEntry<Record<string, unknown> & { environment: string; address: string }>[];
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function deriveEstimatedSeconds(finality: RawChainFinality): number | undefined {
  if (
    finality.kind === 'depth' &&
    typeof finality.value === 'number' &&
    typeof finality.blockTimeMs === 'number'
  ) {
    return Math.max(1, Math.round((finality.value * finality.blockTimeMs) / 1000));
  }
  return finality.estimatedSeconds;
}

export function expandRegistryConfig(raw: RawRegistryConfig): LoadedRegistryConfig {
  const networks: SourcedEntry<Record<string, unknown> & { caip2: string; family: string; networkRef: string; slug: string }>[] = [];
  const assets: SourcedEntry<Record<string, unknown> & { id: string; network: string }>[] = [];
  const schemeDeployments: SourcedEntry<Record<string, unknown> & { caip2: string; scheme: string; status: string }>[] = [];

  for (let chainIndex = 0; chainIndex < raw.chains.length; chainIndex += 1) {
    const chain = raw.chains[chainIndex];
    if (chain === undefined) continue;

    for (let netIndex = 0; netIndex < chain.networks.length; netIndex += 1) {
      const net = chain.networks[netIndex];
      if (net === undefined) continue;
      const netPointer = `/chains/${String(chainIndex)}/networks/${String(netIndex)}`;
      const {
        deployments,
        assets: netAssets,
        sources: netSources,
        finality: netFinality,
        fees: netFees,
        ...netRest
      } = net;
      const mergedFinality: RawChainFinality =
        netFinality !== undefined ? { ...chain.finality, ...netFinality } : chain.finality;
      const { source: finalitySource, ...finalityFields } = mergedFinality;
      const derivedSeconds = deriveEstimatedSeconds(mergedFinality);
      const resolvedFinality: Record<string, unknown> = {
        ...finalityFields,
        ...(derivedSeconds !== undefined ? { estimatedSeconds: derivedSeconds } : {}),
      };
      const resolvedFees =
        chain.fees !== undefined || netFees !== undefined
          ? { ...(chain.fees ?? {}), ...(netFees ?? {}) }
          : undefined;
      const resolvedSources: Record<string, unknown> = {
        ...(finalitySource !== undefined ? { finality: finalitySource } : {}),
        ...(netSources ?? {}),
      };

      networks.push({
        pointer: netPointer,
        data: {
          ...netRest,
          family: chain.family,
          finality: resolvedFinality,
          ...(resolvedFees !== undefined ? { fees: resolvedFees } : {}),
          ...(Object.keys(resolvedSources).length > 0 ? { sources: resolvedSources } : {}),
        },
      });

      for (let depIndex = 0; depIndex < deployments.length; depIndex += 1) {
        const dep = deployments[depIndex];
        if (dep === undefined) continue;
        schemeDeployments.push({
          pointer: `${netPointer}/deployments/${String(depIndex)}`,
          data: {
            caip2: net.caip2,
            ...dep,
          } as Record<string, unknown> & { caip2: string; scheme: string; status: string },
        });
      }

      for (let assetIndex = 0; assetIndex < netAssets.length; assetIndex += 1) {
        const asset = netAssets[assetIndex];
        if (asset === undefined) continue;
        assets.push({
          pointer: `${netPointer}/assets/${String(assetIndex)}`,
          data: {
            network: net.caip2,
            ...asset,
          } as Record<string, unknown> & { id: string; network: string },
        });
      }
    }
  }

  const webhookSigners = raw.webhookSigners.map((signer, index) => ({
    pointer: `/webhookSigners/${String(index)}`,
    data: { ...signer } as Record<string, unknown> & { environment: string; address: string },
  }));

  networks.sort((a, b) => compareStrings(a.data.caip2, b.data.caip2));
  assets.sort((a, b) => compareStrings(a.data.id, b.data.id));
  schemeDeployments.sort(
    (a, b) =>
      compareStrings(a.data.caip2, b.data.caip2) ||
      compareStrings(a.data.scheme, b.data.scheme),
  );
  webhookSigners.sort(
    (a, b) =>
      compareStrings(a.data.environment, b.data.environment) ||
      compareStrings(a.data.address, b.data.address),
  );

  return { raw, networks, assets, schemeDeployments, webhookSigners };
}

export function loadRegistryConfig(dataDir: string): LoadedRegistryConfig {
  const filePath = path.join(dataDir, 'config.json');
  const raw = JSON.parse(readFileSync(filePath, 'utf8')) as RawRegistryConfig;
  return expandRegistryConfig(raw);
}
