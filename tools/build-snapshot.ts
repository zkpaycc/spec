import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import canonicalize from 'canonicalize';
import { loadRegistryConfig } from './load-registry.ts';
import {
  createRegistryValidators,
  validateRegistryDataDir,
} from './validate-registry.ts';

export interface BuildSnapshotOptions {
  readonly tag: string;
  readonly commit: string;
  readonly dataDir?: string;
  readonly outDir?: string;
}

export interface BuiltSnapshot {
  readonly snapshotJson: string;
  readonly sha256: string;
  readonly counts: {
    readonly networks: number;
    readonly assets: number;
    readonly schemeDeployments: number;
    readonly webhookSigners: number;
  };
}

const TBD_RE = /^TBD-[A-Z]+-[0-9]{2}$/;
const STABLE_REGISTRY_TAG_RE = /^registry-v[0-9]+\.[0-9]+\.[0-9]+$/;

function findPlaceholders(value: unknown, pathPrefix: string): string[] {
  const found: string[] = [];
  if (typeof value === 'string') {
    if (TBD_RE.test(value)) {
      found.push(`${pathPrefix}=${value}`);
    }
    return found;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      found.push(...findPlaceholders(value[i], `${pathPrefix}[${String(i)}]`));
    }
    return found;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      found.push(...findPlaceholders(v, `${pathPrefix}.${k}`));
    }
  }
  return found;
}


export function buildSnapshot(opts: BuildSnapshotOptions): BuiltSnapshot {
  if (!/^[0-9a-f]{40}$/.test(opts.commit)) {
    throw new Error(`--commit must be a 40-hex lowercase SHA (got "${opts.commit}")`);
  }
  if (opts.tag.trim().length === 0) {
    throw new Error('--tag must be non-empty');
  }

  const dataDir = opts.dataDir ?? path.resolve(import.meta.dirname, '..', 'registry', 'data');

  const dirCheck = validateRegistryDataDir(dataDir);
  if (dirCheck.failures.length > 0) {
    const details = dirCheck.failures
      .map((f) => `  - ${f.file}#${f.pointer}: ${f.message}`)
      .join('\n');
    throw new Error(`Registry data validation failed for ${dataDir}:\n${details}`);
  }

  const loaded = loadRegistryConfig(dataDir);
  const networks = loaded.networks.map(({ data }) => data);
  const assets = loaded.assets.map(({ data }) => data);
  const schemeDeployments = loaded.schemeDeployments.map(({ data }) => data);
  const webhookSigners = loaded.webhookSigners.map(({ data }) => data);

  if (STABLE_REGISTRY_TAG_RE.test(opts.tag)) {
    const liveNetworks = new Set(
      schemeDeployments.filter((d) => d.status !== 'planned').map((d) => d.caip2),
    );
    const violations: string[] = [];
    for (const net of networks) {
      if (liveNetworks.has(net.caip2)) {
        violations.push(...findPlaceholders(net, `networks[${net.caip2}]`));
      }
    }
    for (const dep of schemeDeployments) {
      if (liveNetworks.has(dep.caip2)) {
        violations.push(...findPlaceholders(dep, `schemeDeployments[${dep.caip2}:${dep.scheme}]`));
      }
    }
    for (const asset of assets) {
      if (liveNetworks.has(asset.network)) {
        violations.push(...findPlaceholders(asset, `assets[${asset.id}]`));
      }
    }
    if (violations.length > 0) {
      throw new Error(
        `Stable tag "${opts.tag}" refused because TBD-* placeholders remain on non-planned networks:\n  - ${violations.join('\n  - ')}`,
      );
    }
  }

  const snapshotObj = {
    specRef: {
      tag: opts.tag,
      commit: opts.commit,
    },
    networks,
    assets,
    schemeDeployments,
    webhookSigners,
  };

  const validators = createRegistryValidators();
  const snapshotFailures = validators.validate('snapshot', snapshotObj, 'snapshot.json');
  if (snapshotFailures.length > 0) {
    const details = snapshotFailures
      .map((f) => `  - ${f.file}#${f.pointer}: ${f.message}`)
      .join('\n');
    throw new Error(`Assembled snapshot failed schema/cross-ref validation:\n${details}`);
  }

  const canonical = canonicalize(snapshotObj);
  if (typeof canonical !== 'string') {
    throw new Error('RFC 8785 canonicalization returned undefined');
  }

  const sha256 = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');

  if (opts.outDir !== undefined) {
    fs.mkdirSync(opts.outDir, { recursive: true });
    fs.writeFileSync(path.join(opts.outDir, 'snapshot.json'), canonical, 'utf8');
    fs.writeFileSync(path.join(opts.outDir, 'snapshot.sha256'), `${sha256}\n`, 'utf8');
  }

  return {
    snapshotJson: canonical,
    sha256,
    counts: {
      networks: networks.length,
      assets: assets.length,
      schemeDeployments: schemeDeployments.length,
      webhookSigners: webhookSigners.length,
    },
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { tag: { type: 'string' }, commit: { type: 'string' }, out: { type: 'string' } },
  });
  if (values.tag === undefined || values.commit === undefined || values.out === undefined) {
    throw new Error('Usage: pnpm registry:build-snapshot --tag <tag> --commit <40-hex> --out <dir>');
  }
  const { sha256, counts } = buildSnapshot({
    tag: values.tag,
    commit: values.commit,
    outDir: path.resolve(values.out),
  });
  console.log(`OK: snapshot.json sha256=${sha256} ${JSON.stringify(counts)}`);
}
