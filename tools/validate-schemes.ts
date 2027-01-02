import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { describeValue } from './describe-value.ts';
import { deriveSuiRegistryId, hexToBytes, strip0x } from './deposit-vectors/derive.ts';
import { checkEip155Anchor, checkEip155Build, isEip155Record } from './eip155-anchor.ts';

export type SchemeStatus =
  | 'draft'
  | 'frozen'
  | 'active'
  | 'issuance-closed'
  | 'recovery-only'
  | 'abandoned';

export interface ArtifactEntry {
  readonly name: string;
  readonly sha256: string;
  readonly native_hash?: string;
  readonly bytes: number;
}

export interface DeploymentEntry {
  readonly caip2: string;
  readonly anchor: string;
  readonly deploy_tx: string;
  readonly deploy_block: number;
  readonly package_id?: string;
  readonly root_id?: string;
  readonly treasury?: string;
  readonly verified_at?: string;
  readonly explorer_verification?: readonly string[];
}

export interface AuditEntry {
  readonly firm: string;
  readonly commit: string;
  readonly report_sha256: string;
  readonly fix_review_sha256?: string;
}

export interface PinEntry {
  readonly store: string;
  readonly cid: string;
  readonly provider?: string;
  readonly providers?: readonly string[];
  readonly artifact?: string;
}

export interface ContractsRelease {
  readonly repo: string;
  readonly tag: string;
  readonly commit: string;
}

export interface SchemeRecord {
  readonly scheme: string;
  readonly family_code: number;
  readonly scheme_byte: number;
  readonly status: SchemeStatus;
  readonly derivation: string;
  readonly anchor: Record<string, unknown>;
  readonly artifacts: readonly ArtifactEntry[];
  readonly build: Record<string, unknown>;
  readonly fee_bps: number;
  readonly fee_rounding: 'ceil';
  readonly treasury?: string | null;
  readonly sweep_abi: string | readonly string[];
  readonly modelled_assets: readonly string[];
  readonly stranded_kinds: readonly string[];
  readonly deployments: readonly DeploymentEntry[];
  readonly audits: readonly AuditEntry[];
  readonly pins: readonly PinEntry[];
  readonly contracts_release: ContractsRelease | null;
  readonly frozen_at: string | null;
  readonly [key: string]: unknown;
}

export interface ValidationFailure {
  readonly file: string;
  readonly pointer: string;
  readonly message: string;
}

export interface ReleaseVerifyOptions {
  readonly apiBaseUrl?: string;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
}

const FROZEN_STATUS_ORDER: readonly SchemeStatus[] = [
  'frozen',
  'active',
  'issuance-closed',
  'recovery-only',
];

const GITHUB_API_BASE_URL = 'https://api.github.com';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

export function createSchemeValidator(): ValidateFunction<SchemeRecord> {
  const schemaRaw = readFileSync(path.join(REPO_ROOT, 'schemes', 'schema.json'), 'utf8');
  const schemaJson = JSON.parse(schemaRaw) as Record<string, unknown>;

  const ajv = new Ajv2020({
    strict: true,
    allErrors: true,
    verbose: false,
  });

  addFormatsModule.default(ajv);

  return ajv.compile<SchemeRecord>(schemaJson);
}

function formatAjvError(err: ErrorObject): { pointer: string; message: string } {
  const pointer = err.instancePath.length > 0 ? err.instancePath : '/';
  const detail = err.message ?? err.keyword;
  if (err.keyword === 'unevaluatedProperties') {
    const prop = (err.params as { unevaluatedProperty?: string }).unevaluatedProperty;
    if (prop !== undefined) {
      return { pointer, message: `${detail}: "${prop}"` };
    }
  }
  if (err.keyword === 'additionalProperties') {
    const prop = (err.params as { additionalProperty?: string }).additionalProperty;
    if (prop !== undefined) {
      return { pointer, message: `${detail}: "${prop}"` };
    }
  }
  return { pointer, message: detail };
}

export function validateSchemeRecord(
  record: unknown,
  options: {
    readonly file: string;
    readonly validate: ValidateFunction<SchemeRecord>;
    readonly checkFilename?: boolean;
  },
): ValidationFailure[] {
  const { file, validate, checkFilename = false } = options;
  const failures: ValidationFailure[] = [];

  if (!validate(record)) {
    for (const err of validate.errors ?? []) {
      const formatted = formatAjvError(err);
      failures.push({
        file,
        pointer: formatted.pointer,
        message: formatted.message,
      });
    }
    return failures;
  }

  const slashIdx = record.scheme.indexOf('/');
  const familyName = record.scheme.slice(0, slashIdx);
  const schemeNum = Number(record.scheme.slice(slashIdx + 1));

  if (schemeNum !== record.scheme_byte) {
    failures.push({
      file,
      pointer: '/scheme_byte',
      message: `scheme_byte (${String(record.scheme_byte)}) must match numeric suffix of scheme "${record.scheme}"`,
    });
  }

  if (checkFilename) {
    const expectedBase = `${familyName}-${String(record.scheme_byte)}.json`;
    const actualBase = path.basename(file);
    if (actualBase !== expectedBase) {
      failures.push({
        file,
        pointer: '/scheme',
        message: `filename "${actualBase}" must match scheme "${record.scheme}" (expected "${expectedBase}")`,
      });
    }
  }

  const seenArtifacts = new Set<string>();
  for (let i = 0; i < record.artifacts.length; i += 1) {
    const artifact = record.artifacts[i];
    if (artifact === undefined) {
      continue;
    }
    if (seenArtifacts.has(artifact.name)) {
      failures.push({
        file,
        pointer: `/artifacts/${String(i)}/name`,
        message: `duplicate artifact name "${artifact.name}"`,
      });
    }
    seenArtifacts.add(artifact.name);
  }

  const seenDeployments = new Set<string>();
  for (let i = 0; i < record.deployments.length; i += 1) {
    const deployment = record.deployments[i];
    if (deployment === undefined) {
      continue;
    }
    if (seenDeployments.has(deployment.caip2)) {
      failures.push({
        file,
        pointer: `/deployments/${String(i)}/caip2`,
        message: `duplicate deployment entry for network "${deployment.caip2}"`,
      });
    }
    seenDeployments.add(deployment.caip2);
    if (record.scheme === 'sui/1') {
      if (deployment.treasury !== undefined) {
        failures.push({
          file,
          pointer: `/deployments/${String(i)}/treasury`,
          message: `${describeValue(deployment.treasury)} is not allowed on sui/1 deployments (fees stay in the contract)`,
        });
      }
    } else if (record.treasury !== undefined && record.treasury !== null) {
      if (deployment.treasury !== record.treasury) {
        failures.push({
          file,
          pointer: `/deployments/${String(i)}/treasury`,
          message: `${describeValue(deployment.treasury)} is not the treasury of the scheme, ${describeValue(record.treasury)}`,
        });
      }
    }
    if (familyName === 'sui' && deployment.root_id !== undefined) {
      if (!/^0x[0-9a-f]{64}$/.test(deployment.root_id)) {
        failures.push({
          file,
          pointer: `/deployments/${String(i)}/root_id`,
          message: `sui root_id must be a normalized 32-byte lowercase hex address`,
        });
      } else {
        const reg0 = deriveSuiRegistryId(hexToBytes(strip0x(deployment.root_id)), 0n).address;
        if (deployment.anchor !== reg0) {
          failures.push({
            file,
            pointer: `/deployments/${String(i)}/anchor`,
            message: `sui deployment anchor ${deployment.anchor} must equal Registry #0 derived from root_id (${reg0})`,
          });
        }
      }
    }
  }

  if (isEip155Record(record)) {
    failures.push(...checkEip155Anchor(record).map((mismatch) => ({ file, ...mismatch })));
  }
  return failures;
}

export function checkSchemeImmutability(
  baseRecord: SchemeRecord,
  headRecord: SchemeRecord | null,
  file: string,
): ValidationFailure[] {
  if (baseRecord.frozen_at === null) {
    return [];
  }

  if (headRecord === null) {
    return [
      {
        file,
        pointer: '/',
        message: `cannot delete frozen scheme record "${baseRecord.scheme}" (frozen_at: ${baseRecord.frozen_at})`,
      },
    ];
  }

  const failures: ValidationFailure[] = [];

  const baseStatusIdx = FROZEN_STATUS_ORDER.indexOf(baseRecord.status);
  const headStatusIdx = FROZEN_STATUS_ORDER.indexOf(headRecord.status);

  if (baseStatusIdx === -1) {
    failures.push({
      file,
      pointer: '/status',
      message: `base record has frozen_at set but invalid frozen status "${baseRecord.status}"`,
    });
  } else if (headStatusIdx === -1 || headStatusIdx < baseStatusIdx) {
    failures.push({
      file,
      pointer: '/status',
      message: `frozen scheme status cannot move from "${baseRecord.status}" to "${headRecord.status}" (only forward along ${FROZEN_STATUS_ORDER.join(' -> ')})`,
    });
  }

  if (headRecord.deployments.length < baseRecord.deployments.length) {
    failures.push({
      file,
      pointer: '/deployments',
      message: `cannot remove existing deployments from frozen scheme "${baseRecord.scheme}" (had ${String(baseRecord.deployments.length)}, now ${String(headRecord.deployments.length)})`,
    });
  } else {
    for (let i = 0; i < baseRecord.deployments.length; i += 1) {
      if (!isDeepStrictEqual(baseRecord.deployments[i], headRecord.deployments[i])) {
        failures.push({
          file,
          pointer: `/deployments/${String(i)}`,
          message: `cannot modify existing deployment entry at index ${String(i)} on frozen scheme "${baseRecord.scheme}"`,
        });
      }
    }
  }

  const allKeys = new Set<string>([
    ...Object.keys(baseRecord),
    ...Object.keys(headRecord),
  ]);
  allKeys.delete('status');
  allKeys.delete('deployments');

  for (const key of [...allKeys].sort()) {
    const baseHas = Object.prototype.hasOwnProperty.call(baseRecord, key);
    const headHas = Object.prototype.hasOwnProperty.call(headRecord, key);
    if (!baseHas || !headHas || !isDeepStrictEqual(baseRecord[key], headRecord[key])) {
      failures.push({
        file,
        pointer: `/${key}`,
        message: `field "${key}" is immutable once frozen_at is set on scheme "${baseRecord.scheme}"`,
      });
    }
  }

  return failures;
}

interface GitHubReleaseAsset {
  readonly name: string;
  readonly url?: string;
  readonly browser_download_url?: string;
}

interface GitHubReleaseResponse {
  readonly assets?: readonly GitHubReleaseAsset[];
}

interface GitHubCommitResponse {
  readonly sha?: string;
}

function buildAuthHeaders(accept: string, token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    'User-Agent': 'zkpay-spec-scheme-validator',
  };
  if (token !== undefined && token.length > 0) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

async function downloadReleaseAsset(
  asset: GitHubReleaseAsset,
  fetchImpl: typeof fetch,
  token?: string,
): Promise<{ readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly error: string }> {
  const useApiUrl = asset.url !== undefined && asset.url.length > 0;
  const targetUrl = useApiUrl ? asset.url : asset.browser_download_url;
  if (targetUrl === undefined || targetUrl.length === 0) {
    return { ok: false, error: `release asset "${asset.name}" has no download URL` };
  }

  const accept = useApiUrl ? 'application/octet-stream' : '*/*';
  const response = await fetchImpl(targetUrl, {
    headers: buildAuthHeaders(accept, token),
    redirect: 'follow',
  });

  if (!response.ok) {
    return {
      ok: false,
      error: `failed to download release asset "${asset.name}" (HTTP ${String(response.status)})`,
    };
  }

  const arrayBuffer = await response.arrayBuffer();
  return { ok: true, bytes: new Uint8Array(arrayBuffer) };
}

async function fetchGitHubJson(
  url: string,
  label: string,
  fetchImpl: typeof fetch,
  token?: string,
): Promise<{ readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly error: string }> {
  try {
    const response = await fetchImpl(url, {
      headers: buildAuthHeaders('application/vnd.github+json', token),
    });
    if (!response.ok) {
      return { ok: false, error: `${label} returned HTTP ${String(response.status)}` };
    }
    return { ok: true, data: await response.json() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `failed to fetch ${label}: ${message}` };
  }
}

interface ReleasedArtifact {
  readonly bytes?: Uint8Array;
  readonly failures: readonly { readonly pointer: string; readonly message: string }[];
}

async function verifyReleaseArtifact(
  artifact: ArtifactEntry,
  assetByName: ReadonlyMap<string, GitHubReleaseAsset>,
  releaseName: string,
  fetchImpl: typeof fetch,
  token?: string,
): Promise<ReleasedArtifact> {
  const asset = assetByName.get(artifact.name);
  if (asset === undefined) {
    const message = `artifact "${artifact.name}" not found in contracts release ${releaseName}`;
    return { failures: [{ pointer: '/name', message }] };
  }

  const downloaded = await downloadReleaseAsset(asset, fetchImpl, token);
  if (!downloaded.ok) {
    return { failures: [{ pointer: '', message: downloaded.error }] };
  }

  const { bytes } = downloaded;
  const failures: { readonly pointer: string; readonly message: string }[] = [];
  const actualBytes = bytes.byteLength;
  if (actualBytes !== artifact.bytes) {
    failures.push({
      pointer: '/bytes',
      message: `artifact "${artifact.name}" byte size mismatch in ${releaseName}: expected ${String(artifact.bytes)}, got ${String(actualBytes)}`,
    });
  }

  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  if (actualSha256 !== artifact.sha256) {
    failures.push({
      pointer: '/sha256',
      message: `artifact "${artifact.name}" sha256 mismatch in ${releaseName}: expected ${artifact.sha256}, got ${actualSha256}`,
    });
  }
  return { bytes, failures };
}

export async function verifyContractsRelease(
  record: SchemeRecord,
  file: string,
  options: ReleaseVerifyOptions = {},
): Promise<ValidationFailure[]> {
  if (record.contracts_release === null) {
    return [];
  }

  const { repo, tag, commit } = record.contracts_release;
  const { fetchImpl = fetch, token } = options;
  const apiBaseUrl = (options.apiBaseUrl ?? GITHUB_API_BASE_URL).replace(/\/+$/, '');
  const repoUrl = `${apiBaseUrl}/repos/${repo}`;
  const releaseName = `${repo}@${tag}`;

  const release = await fetchGitHubJson(
    `${repoUrl}/releases/tags/${encodeURIComponent(tag)}`,
    `contracts release ${releaseName}`,
    fetchImpl,
    token,
  );
  if (!release.ok) {
    return [{ file, pointer: '/contracts_release', message: release.error }];
  }

  const failures: ValidationFailure[] = [];

  const tagCommit = await fetchGitHubJson(
    `${repoUrl}/commits/refs/tags/${encodeURIComponent(tag)}`,
    `commit of tag ${releaseName}`,
    fetchImpl,
    token,
  );
  if (!tagCommit.ok) {
    failures.push({ file, pointer: '/contracts_release/commit', message: tagCommit.error });
  } else {
    const { sha } = tagCommit.data as GitHubCommitResponse;
    if (sha !== commit) {
      failures.push({
        file,
        pointer: '/contracts_release/commit',
        message: `tag ${releaseName} points to ${String(sha)}, but the scheme record names ${commit}`,
      });
    }
  }

  const { assets = [] } = release.data as GitHubReleaseResponse;
  const assetByName = new Map(
    assets.map((asset): [string, GitHubReleaseAsset] => [asset.name, asset]),
  );
  for (const [index, artifact] of record.artifacts.entries()) {
    const { bytes, failures: artifactFailures } = await verifyReleaseArtifact(
      artifact,
      assetByName,
      releaseName,
      fetchImpl,
      token,
    );
    failures.push(
      ...artifactFailures.map(({ pointer, message }) => ({
        file,
        pointer: `/artifacts/${String(index)}${pointer}`,
        message,
      })),
    );
    if (artifact.name === 'build.json' && bytes !== undefined && isEip155Record(record)) {
      const mismatches = checkEip155Build(record, new TextDecoder().decode(bytes));
      failures.push(...mismatches.map((mismatch) => ({ file, ...mismatch })));
    }
  }

  return failures;
}

function isRecordFile(name: string): boolean {
  return name.endsWith('.json') && name !== 'schema.json';
}

function readBaseRecords(repoRoot: string, baseRef: string): ReadonlyMap<string, SchemeRecord> {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  const names = git('ls-tree', '--name-only', `${baseRef}:schemes`).split('\n').filter(isRecordFile);
  return new Map(
    names.map((name) => [name, JSON.parse(git('show', `${baseRef}:schemes/${name}`)) as SchemeRecord]),
  );
}

export async function validateSchemes(
  options: {
    readonly repoRoot?: string;
    readonly baseRef?: string | undefined;
    readonly releases?: ReleaseVerifyOptions | undefined;
  } = {},
): Promise<ValidationFailure[]> {
  const { repoRoot = REPO_ROOT, baseRef, releases } = options;
  const schemesDir = path.join(repoRoot, 'schemes');
  const validate = createSchemeValidator();
  const failures: ValidationFailure[] = [];
  const validRecords = new Map<string, SchemeRecord>();
  const names = readdirSync(schemesDir).filter(isRecordFile).sort();

  for (const name of names) {
    const record: unknown = JSON.parse(readFileSync(path.join(schemesDir, name), 'utf8'));
    const recordFailures = validateSchemeRecord(record, {
      file: `schemes/${name}`,
      validate,
      checkFilename: true,
    });
    failures.push(...recordFailures);
    if (recordFailures.length === 0) validRecords.set(name, record as SchemeRecord);
  }

  if (baseRef !== undefined) {
    for (const [name, baseRecord] of readBaseRecords(repoRoot, baseRef)) {
      const record = validRecords.get(name) ?? null;
      if (record === null && names.includes(name)) continue;
      failures.push(...checkSchemeImmutability(baseRecord, record, `schemes/${name}`));
    }
  }

  if (releases !== undefined) {
    for (const [name, record] of validRecords) {
      if (record.contracts_release === null) continue;
      failures.push(...(await verifyContractsRelease(record, `schemes/${name}`, releases)));
    }
  }

  return failures;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { 'base-ref': { type: 'string' }, 'verify-releases': { type: 'boolean' } },
  });
  const token = process.env['CONTRACTS_RELEASE_TOKEN'] ?? process.env['GITHUB_TOKEN'];
  const failures = await validateSchemes({
    baseRef: values['base-ref'],
    releases:
      values['verify-releases'] === true ? { ...(token !== undefined ? { token } : {}) } : undefined,
  });
  for (const { file, pointer, message } of failures) {
    console.error(`FAIL ${file} ${pointer}: ${message}`);
  }
  if (failures.length > 0) process.exitCode = 1;
  else console.log('schemes:validate OK');
}
