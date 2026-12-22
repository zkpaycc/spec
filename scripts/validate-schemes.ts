import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';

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
  readonly upgrade_cap_deleted_in?: string;
  readonly treasury?: string;
  readonly canonical_forwarder?: string;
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
  readonly commit?: string;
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

export interface DirectoryValidationResult {
  readonly checkedFiles: readonly string[];
  readonly verifiedReleases: number;
  readonly failures: readonly ValidationFailure[];
}

const FROZEN_STATUS_ORDER: readonly SchemeStatus[] = [
  'frozen',
  'active',
  'issuance-closed',
  'recovery-only',
];

const SHA256_LINE_RE = /^([0-9a-f]{64}) [ *](.+)$/;
const GITHUB_API_BASE_URL = 'https://api.github.com';

function resolveDefaultPaths(): { repoRoot: string; schemesDir: string; schemaPath: string } {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  const schemesDir = path.join(repoRoot, 'schemes');
  const schemaPath = path.join(schemesDir, 'schema.json');
  return { repoRoot, schemesDir, schemaPath };
}

export function createSchemeValidator(schemaPath?: string): ValidateFunction<SchemeRecord> {
  const resolvedPath = schemaPath ?? resolveDefaultPaths().schemaPath;
  const schemaRaw = readFileSync(resolvedPath, 'utf8');
  const schemaJson = JSON.parse(schemaRaw) as Record<string, unknown>;

  const ajv = new Ajv2020({
    strict: true,
    allErrors: true,
    verbose: false,
  });

  // ajv-formats is published as CJS; under NodeNext ESM `.default` exposes the callable plugin.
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

export function parseSha256Sums(content: string): {
  readonly entries: ReadonlyMap<string, string>;
  readonly errors: readonly string[];
} {
  const entries = new Map<string, string>();
  const errors: string[] = [];
  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line === undefined || line.trim().length === 0 || line.startsWith('#')) {
      continue;
    }
    const match = SHA256_LINE_RE.exec(line);
    if (match === null) {
      errors.push(`SHA256SUMS line ${String(idx + 1)} is malformed: "${line}"`);
      continue;
    }
    const hash = match[1];
    const filename = match[2];
    if (hash === undefined || filename === undefined) {
      continue;
    }
    entries.set(filename, hash);
  }

  return { entries, errors };
}

interface GitHubReleaseAsset {
  readonly name: string;
  readonly url?: string;
  readonly browser_download_url?: string;
}

interface GitHubReleaseResponse {
  readonly tag_name?: string;
  readonly assets?: readonly GitHubReleaseAsset[];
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

export async function verifyContractsRelease(
  record: SchemeRecord,
  file: string,
  options: ReleaseVerifyOptions = {},
): Promise<ValidationFailure[]> {
  if (record.contracts_release === null) {
    return [];
  }

  const { repo, tag } = record.contracts_release;
  const apiBaseUrl = (options.apiBaseUrl ?? GITHUB_API_BASE_URL).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const token = options.token;

  const releaseUrl = `${apiBaseUrl}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  let response: Response;
  try {
    response = await fetchImpl(releaseUrl, {
      headers: buildAuthHeaders('application/vnd.github+json', token),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [
      {
        file,
        pointer: '/contracts_release',
        message: `failed to fetch contracts release ${repo}@${tag}: ${message}`,
      },
    ];
  }

  if (!response.ok) {
    return [
      {
        file,
        pointer: '/contracts_release',
        message: `contracts release ${repo}@${tag} returned HTTP ${String(response.status)}`,
      },
    ];
  }

  const releaseData = (await response.json()) as GitHubReleaseResponse;
  const assets = releaseData.assets ?? [];
  const assetByName = new Map<string, GitHubReleaseAsset>();
  for (const asset of assets) {
    assetByName.set(asset.name, asset);
  }

  const failures: ValidationFailure[] = [];
  const schemeSlug = record.scheme.replace('/', '-');

  let checksumEntries: ReadonlyMap<string, string> | null = null;
  const sumsAsset =
    assetByName.get('SHA256SUMS') ?? assetByName.get(`${schemeSlug}-SHA256SUMS`);
  if (sumsAsset !== undefined) {
    const downloadedSums = await downloadReleaseAsset(sumsAsset, fetchImpl, token);
    if (!downloadedSums.ok) {
      failures.push({
        file,
        pointer: '/contracts_release',
        message: downloadedSums.error,
      });
    } else {
      const parsed = parseSha256Sums(new TextDecoder().decode(downloadedSums.bytes));
      for (const parseErr of parsed.errors) {
        failures.push({
          file,
          pointer: '/contracts_release',
          message: parseErr,
        });
      }
      checksumEntries = parsed.entries;
    }
  }

  for (let i = 0; i < record.artifacts.length; i += 1) {
    const artifact = record.artifacts[i];
    if (artifact === undefined) {
      continue;
    }

    const asset =
      assetByName.get(artifact.name) ?? assetByName.get(`${schemeSlug}-${artifact.name}`);
    if (asset === undefined) {
      failures.push({
        file,
        pointer: `/artifacts/${String(i)}/name`,
        message: `artifact "${artifact.name}" not found in contracts release ${repo}@${tag}`,
      });
      continue;
    }

    const downloaded = await downloadReleaseAsset(asset, fetchImpl, token);
    if (!downloaded.ok) {
      failures.push({
        file,
        pointer: `/artifacts/${String(i)}`,
        message: downloaded.error,
      });
      continue;
    }

    if (downloaded.bytes.byteLength !== artifact.bytes) {
      failures.push({
        file,
        pointer: `/artifacts/${String(i)}/bytes`,
        message: `artifact "${artifact.name}" byte size mismatch in ${repo}@${tag}: expected ${String(artifact.bytes)}, got ${String(downloaded.bytes.byteLength)}`,
      });
    }

    const actualSha256 = createHash('sha256').update(downloaded.bytes).digest('hex');
    if (actualSha256 !== artifact.sha256) {
      failures.push({
        file,
        pointer: `/artifacts/${String(i)}/sha256`,
        message: `artifact "${artifact.name}" sha256 mismatch in ${repo}@${tag}: expected ${artifact.sha256}, got ${actualSha256}`,
      });
    }

    if (checksumEntries !== null) {
      const sumsHash = checksumEntries.get(artifact.name);
      if (sumsHash !== undefined && sumsHash !== artifact.sha256) {
        failures.push({
          file,
          pointer: `/artifacts/${String(i)}/sha256`,
          message: `release SHA256SUMS entry for "${artifact.name}" (${sumsHash}) disagrees with scheme record (${artifact.sha256})`,
        });
      }
    }
  }

  return failures;
}

function readBaseRecordsFromGit(
  repoRoot: string,
  schemesRelDir: string,
  baseRef: string,
): {
  readonly records: ReadonlyMap<string, SchemeRecord>;
  readonly errors: readonly ValidationFailure[];
} {
  const normalizedRelDir = schemesRelDir.split(path.sep).join('/').replace(/\/+$/, '');
  const prefix = normalizedRelDir === '.' ? '' : `${normalizedRelDir}/`;
  const listOut = execFileSync(
    'git',
    ['ls-tree', '-r', '--name-only', baseRef, '--', normalizedRelDir],
    { cwd: repoRoot, encoding: 'utf8' },
  );

  const records = new Map<string, SchemeRecord>();
  const errors: ValidationFailure[] = [];

  for (const rawLine of listOut.split(/\r?\n/)) {
    const relPath = rawLine.trim();
    if (relPath.length === 0) {
      continue;
    }
    if (prefix.length > 0 && !relPath.startsWith(prefix)) {
      continue;
    }
    // Only top-level scheme records under schemes/<slug>.json (skip schema.json and fixtures/)
    const withoutPrefix = relPath.slice(prefix.length);
    if (
      withoutPrefix.includes('/') ||
      !withoutPrefix.endsWith('.json') ||
      withoutPrefix === 'schema.json'
    ) {
      continue;
    }

    const fileContent = execFileSync('git', ['show', `${baseRef}:${relPath}`], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    try {
      const parsed = JSON.parse(fileContent) as SchemeRecord;
      records.set(withoutPrefix, parsed);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push({
        file: relPath,
        pointer: '/',
        message: `failed to parse base record at ${baseRef}:${relPath}: ${message}`,
      });
    }
  }

  return { records, errors };
}

function resolveGitRepoRoot(startDir: string): string {
  return execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: startDir,
    encoding: 'utf8',
  }).trim();
}

export async function validateSchemesDirectory(options: {
  readonly repoRoot?: string;
  readonly schemesDir?: string;
  readonly schemaPath?: string;
  readonly baseRef?: string;
  readonly verifyReleases?: boolean;
  readonly releaseOptions?: ReleaseVerifyOptions;
} = {}): Promise<DirectoryValidationResult> {
  const defaults = resolveDefaultPaths();
  const schemesDir = options.schemesDir ?? defaults.schemesDir;
  const repoRoot =
    options.repoRoot ??
    (options.schemesDir !== undefined && options.baseRef !== undefined
      ? resolveGitRepoRoot(schemesDir)
      : options.schemesDir !== undefined
        ? path.dirname(schemesDir)
        : defaults.repoRoot);
  const schemaPath = options.schemaPath ?? defaults.schemaPath;

  const validate = createSchemeValidator(schemaPath);
  const failures: ValidationFailure[] = [];
  const checkedFiles: string[] = [];
  const headRecords = new Map<string, SchemeRecord>();

  const dirEntries = readdirSync(schemesDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith('.json') &&
        entry.name !== 'schema.json',
    )
    .map((entry) => entry.name)
    .sort();

  for (const filename of dirEntries) {
    const absPath = path.join(schemesDir, filename);
    const displayPath = path.relative(repoRoot, absPath) || filename;
    checkedFiles.push(displayPath);

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(absPath, 'utf8')) as unknown;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failures.push({
        file: displayPath,
        pointer: '/',
        message: `invalid JSON: ${message}`,
      });
      continue;
    }

    const recordFailures = validateSchemeRecord(parsed, {
      file: displayPath,
      validate,
      checkFilename: true,
    });
    failures.push(...recordFailures);

    if (recordFailures.length === 0) {
      headRecords.set(filename, parsed as SchemeRecord);
    }
  }

  if (options.baseRef !== undefined && options.baseRef.length > 0) {
    const schemesRelDir = path.relative(repoRoot, schemesDir) || '.';
    const baseData = readBaseRecordsFromGit(repoRoot, schemesRelDir, options.baseRef);
    failures.push(...baseData.errors);

    for (const [filename, baseRecord] of baseData.records) {
      const displayPath = path.join(schemesRelDir, filename);
      const headRecord = headRecords.get(filename) ?? null;
      // Only skip immutability check if the file still exists on disk and already failed schema validation
      const fileExistsInHead = dirEntries.includes(filename);
      if (fileExistsInHead && headRecord === null) {
        continue;
      }
      failures.push(...checkSchemeImmutability(baseRecord, headRecord, displayPath));
    }
  }

  let verifiedReleases = 0;
  if (options.verifyReleases === true) {
    for (const [filename, record] of headRecords) {
      if (record.contracts_release === null) {
        continue;
      }
      verifiedReleases += 1;
      const displayPath = path.relative(repoRoot, path.join(schemesDir, filename)) || filename;
      const releaseFailures = await verifyContractsRelease(
        record,
        displayPath,
        options.releaseOptions,
      );
      failures.push(...releaseFailures);
    }
  }

  return { checkedFiles, verifiedReleases, failures };
}

interface ParsedCliArgs {
  readonly schemesDir?: string;
  readonly schemaPath?: string;
  readonly baseRef?: string;
  readonly verifyReleases: boolean;
  readonly apiBaseUrl?: string;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let schemesDir: string | undefined;
  let schemaPath: string | undefined;
  let baseRef: string | undefined;
  let verifyReleases = false;
  let apiBaseUrl: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--schemes-dir') {
      schemesDir = argv[i + 1];
      i += 1;
    } else if (arg === '--schema') {
      schemaPath = argv[i + 1];
      i += 1;
    } else if (arg === '--base-ref') {
      baseRef = argv[i + 1];
      i += 1;
    } else if (arg === '--verify-releases') {
      verifyReleases = true;
    } else if (arg === '--api-base-url') {
      apiBaseUrl = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${String(arg)}`);
    }
  }

  return {
    ...(schemesDir !== undefined ? { schemesDir } : {}),
    ...(schemaPath !== undefined ? { schemaPath } : {}),
    ...(baseRef !== undefined ? { baseRef } : {}),
    verifyReleases,
    ...(apiBaseUrl !== undefined ? { apiBaseUrl } : {}),
  };
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const args = parseCliArgs(argv);
  const token =
    process.env['CONTRACTS_RELEASE_TOKEN'] ?? process.env['GITHUB_TOKEN'] ?? undefined;

  const result = await validateSchemesDirectory({
    ...(args.schemesDir !== undefined ? { schemesDir: path.resolve(args.schemesDir) } : {}),
    ...(args.schemaPath !== undefined ? { schemaPath: path.resolve(args.schemaPath) } : {}),
    ...(args.baseRef !== undefined ? { baseRef: args.baseRef } : {}),
    verifyReleases: args.verifyReleases,
    releaseOptions: {
      ...(args.apiBaseUrl !== undefined ? { apiBaseUrl: args.apiBaseUrl } : {}),
      ...(token !== undefined ? { token } : {}),
    },
  });

  if (result.failures.length > 0) {
    console.error('Scheme record validation failed:');
    for (const failure of result.failures) {
      console.error(`  - ${failure.file} (${failure.pointer}): ${failure.message}`);
    }
    return 1;
  }

  const releaseSummary = args.verifyReleases
    ? `, verified ${String(result.verifiedReleases)} contracts release(s)`
    : '';
  const immutabilitySummary =
    args.baseRef !== undefined ? `, immutability checked against ${args.baseRef}` : '';

  console.log(
    `Verified ${String(result.checkedFiles.length)} scheme record(s)${immutabilitySummary}${releaseSummary}.`,
  );
  return 0;
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  process.exitCode = await main();
}
