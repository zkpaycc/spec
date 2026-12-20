import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import canonicalize from 'canonicalize';
import {
  createRegistryValidators,
  validateRegistryDataDir,
} from '../../scripts/validate-registry.ts';

export interface BuildSnapshotOptions {
  readonly tag: string;
  readonly commit: string;
  readonly dataDir?: string;
  readonly schemaDir?: string;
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

function resolveRepoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function readJsonFilesInSubdir(dataDir: string, subdir: string): unknown[] {
  const dir = path.join(dataDir, subdir);
  if (!fs.existsSync(dir)) {
    return [];
  }
  const files = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();

  return files.map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as unknown);
}

function readWebhookSigners(dataDir: string): unknown[] {
  const filePath = path.join(dataDir, 'webhook-signers.json');
  if (fs.existsSync(filePath)) {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error(`${filePath} must contain a JSON array`);
    }
    return parsed;
  }
  return readJsonFilesInSubdir(dataDir, 'webhook-signers');
}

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

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Validates `dataDir`, assembles the canonical `{ specRef, networks, assets, schemeDeployments, webhookSigners }`
 * snapshot, enforces the stable-tag no-placeholder guard, and serializes as RFC 8785 (JCS) JSON with no trailing newline.
 */
export function buildSnapshot(opts: BuildSnapshotOptions): BuiltSnapshot {
  if (!/^[0-9a-f]{40}$/.test(opts.commit)) {
    throw new Error(`--commit must be a 40-hex lowercase SHA (got "${opts.commit}")`);
  }
  if (opts.tag.trim().length === 0) {
    throw new Error('--tag must be non-empty');
  }

  const repoRoot = resolveRepoRoot();
  const dataDir = opts.dataDir ?? path.join(repoRoot, 'registry', 'data');
  const schemaDir = opts.schemaDir ?? path.join(repoRoot, 'registry', 'schema');

  const dirCheck = validateRegistryDataDir(dataDir, schemaDir);
  if (dirCheck.failures.length > 0) {
    const details = dirCheck.failures
      .map((f) => `  - ${f.file}#${f.pointer}: ${f.message}`)
      .join('\n');
    throw new Error(`Registry data validation failed for ${dataDir}:\n${details}`);
  }

  const networks = (readJsonFilesInSubdir(dataDir, 'networks') as Array<{ caip2: string }>).sort(
    (a, b) => compareStrings(a.caip2, b.caip2),
  );
  const assets = (
    readJsonFilesInSubdir(dataDir, 'assets') as Array<{ id: string; network: string }>
  ).sort((a, b) => compareStrings(a.id, b.id));
  const schemeDeployments = (
    readJsonFilesInSubdir(dataDir, 'scheme-deployments') as Array<{
      caip2: string;
      scheme: string;
      status: string;
    }>
  ).sort(
    (a, b) => compareStrings(a.caip2, b.caip2) || compareStrings(a.scheme, b.scheme),
  );
  const webhookSigners = (
    readWebhookSigners(dataDir) as Array<{ environment: string; address: string }>
  ).sort(
    (a, b) =>
      compareStrings(a.environment, b.environment) || compareStrings(a.address, b.address),
  );

  // Stable tags (registry-vX.Y.Z without prerelease suffix) refuse any TBD-* placeholder
  // on a network that has a scheme deployment past "planned" (including its assets/deployments).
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

  const validators = createRegistryValidators(schemaDir);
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

  // Exact bytes with NO trailing newline (ARCH-04).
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

function parseArgs(argv: readonly string[]): BuildSnapshotOptions {
  let tag: string | undefined;
  let commit: string | undefined;
  let dataDir: string | undefined;
  let outDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--tag' && next !== undefined) {
      tag = next;
      i += 1;
    } else if (arg === '--commit' && next !== undefined) {
      commit = next;
      i += 1;
    } else if (arg === '--data' && next !== undefined) {
      dataDir = path.resolve(next);
      i += 1;
    } else if (arg === '--out' && next !== undefined) {
      outDir = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: "${String(arg)}"`);
    }
  }

  if (tag === undefined || commit === undefined) {
    throw new Error(
      'Usage: node registry/scripts/build-snapshot.ts --tag <tag> --commit <40-hex> [--data <dir>] [--out <dir>]',
    );
  }

  return {
    tag,
    commit,
    ...(dataDir !== undefined ? { dataDir } : {}),
    outDir: outDir ?? process.cwd(),
  };
}

const currentFile = fileURLToPath(import.meta.url);
const entryArg = process.argv[1];
if (entryArg !== undefined && path.resolve(entryArg) === currentFile) {
  const opts = parseArgs(process.argv.slice(2));
  const result = buildSnapshot(opts);
  console.log(
    `OK: wrote snapshot.json (${String(result.snapshotJson.length)} bytes, sha256=${result.sha256}) — networks=${String(result.counts.networks)}, assets=${String(result.counts.assets)}, deployments=${String(result.counts.schemeDeployments)}, signers=${String(result.counts.webhookSigners)}`,
  );
}
