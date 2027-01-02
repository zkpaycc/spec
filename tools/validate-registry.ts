import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { checkSchemeDeployments } from './check-scheme-deployments.ts';
import { deriveSuiRegistryId, hexToBytes as deriveHexToBytes, strip0x } from './deposit-vectors/derive.ts';
import { expandRegistryConfig, type RawRegistryConfig } from './load-registry.ts';

export type RegistryEntryKind =
  | 'config'
  | 'network'
  | 'asset'
  | 'scheme-deployment'
  | 'webhook-signer'
  | 'snapshot'
  | 'public-rpcs';

export interface RegistryValidationFailure {
  readonly file: string;
  readonly pointer: string;
  readonly message: string;
}

export interface RegistryValidationResult {
  readonly checkedFiles: readonly string[];
  readonly failures: readonly RegistryValidationFailure[];
}

interface NetworkShape {
  readonly caip2: string;
  readonly family: string;
  readonly slug: string;
  readonly networkRef: string;
}

interface AssetShape {
  readonly id: string;
  readonly network: string;
}

interface SchemeDeploymentShape {
  readonly caip2: string;
  readonly scheme: string;
  readonly status: string;
  readonly anchor: string;
  readonly packageId?: string;
  readonly rootId?: string;
  readonly registries?: readonly string[];
  readonly treasury?: string;
}

const SUI_HEX_RE = /^0x[0-9a-f]{64}$/;
const MAX_SUI_REGISTRY_INDEX = 1024;

function checkSuiDeploymentInvariants(
  dep: SchemeDeploymentShape,
  file: string,
  pointer: string,
): RegistryValidationFailure[] {
  if (dep.scheme !== 'sui/1') return [];
  const failures: RegistryValidationFailure[] = [];
  if (dep.treasury !== undefined) {
    failures.push({
      file,
      pointer: `${pointer}/treasury`,
      message: 'sui/1 deployments must not set treasury (fees stay in the contract)',
    });
  }
  if (dep.packageId === undefined) {
    failures.push({
      file,
      pointer: `${pointer}/packageId`,
      message: 'sui/1 deployments require packageId',
    });
  }
  if (dep.rootId === undefined) {
    failures.push({
      file,
      pointer: `${pointer}/rootId`,
      message: 'sui/1 deployments require rootId',
    });
  }
  if (dep.registries === undefined || dep.registries.length === 0) {
    failures.push({
      file,
      pointer: `${pointer}/registries`,
      message: 'sui/1 deployments require registries',
    });
  }
  if (dep.status === 'planned') return failures;
  if (typeof dep.rootId !== 'string' || !SUI_HEX_RE.test(dep.rootId)) {
    if (dep.rootId !== undefined) {
      failures.push({
        file,
        pointer: `${pointer}/rootId`,
        message: 'sui deployment rootId must be a normalized 32-byte lowercase hex address',
      });
    }
    return failures;
  }
  const registries = dep.registries ?? [];
  if (registries.length > 0 && !registries.includes(dep.anchor)) {
    failures.push({
      file,
      pointer: `${pointer}/anchor`,
      message: `sui deployment anchor "${dep.anchor}" must be listed in registries`,
    });
  }
  const rootBytes = deriveHexToBytes(strip0x(dep.rootId));
  const validDerived = new Set<string>();
  for (let i = 0; i <= MAX_SUI_REGISTRY_INDEX; i += 1) {
    validDerived.add(deriveSuiRegistryId(rootBytes, BigInt(i)).address);
  }
  for (let i = 0; i < registries.length; i += 1) {
    const reg = registries[i];
    if (reg === undefined || !SUI_HEX_RE.test(reg)) {
      failures.push({
        file,
        pointer: `${pointer}/registries/${String(i)}`,
        message: `sui registry "${String(reg)}" must be a normalized 32-byte lowercase hex address`,
      });
      continue;
    }
    if (!validDerived.has(reg)) {
      failures.push({
        file,
        pointer: `${pointer}/registries/${String(i)}`,
        message: `sui registry "${reg}" does not derive from rootId "${dep.rootId}" for index 0..${String(MAX_SUI_REGISTRY_INDEX)}`,
      });
    }
  }
  return failures;
}

interface WebhookSignerShape {
  readonly address: string;
  readonly environment: string;
}

interface SnapshotShape {
  readonly networks: readonly NetworkShape[];
  readonly assets: readonly AssetShape[];
  readonly schemeDeployments: readonly SchemeDeploymentShape[];
  readonly webhookSigners: readonly WebhookSignerShape[];
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const FORBIDDEN_KEY_RE =
  /(^|[_-])(rpc|endpoint|secret|password|mnemonic|key|bearer)($|[_-])|rpcurl|apikey|privatekey|authtoken|accesstoken/i;
const WS_URL_RE = /^wss?:\/\//i;
const HTTP_URL_RE = /^https?:\/\//i;
const ALLOWED_URL_ANCESTOR_KEYS = new Set(['explorers', 'sources']);

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function encodeBase58(bytes: Uint8Array): string {
  let leadingZeros = 0;
  for (const byte of bytes) {
    if (byte === 0) {
      leadingZeros += 1;
    } else {
      break;
    }
  }

  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }

  let encoded = '';
  while (value > 0n) {
    const rem = Number(value % 58n);
    encoded = (BASE58_ALPHABET[rem] ?? '') + encoded;
    value /= 58n;
  }

  return '1'.repeat(leadingZeros) + encoded;
}

function hexToBytes(hexWithPrefix: string): Uint8Array | null {
  if (!/^0x([0-9a-f]{2})+$/.test(hexWithPrefix)) {
    return null;
  }
  const body = hexWithPrefix.slice(2);
  const out = new Uint8Array(body.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(body.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function checkNetworkRefCaip2Consistency(
  network: NetworkShape,
  file: string,
  basePointer: string,
): RegistryValidationFailure[] {
  const failures: RegistryValidationFailure[] = [];
  const bytes = hexToBytes(network.networkRef);
  if (bytes === null) {
    return failures;
  }

  const pointer = `${basePointer}/caip2`;

  if (network.family === 'eip155') {
    if (bytes.length === 0 || bytes.length > 32 || bytes[0] === 0) {
      failures.push({
        file,
        pointer: `${basePointer}/networkRef`,
        message: 'eip155 networkRef must be a minimal big-endian positive chain ID (no leading 0x00 byte, 1..32 bytes)',
      });
      return failures;
    }
    let chainId = 0n;
    for (const byte of bytes) {
      chainId = (chainId << 8n) | BigInt(byte);
    }
    const expected = `eip155:${chainId.toString(10)}`;
    if (network.caip2 !== expected) {
      failures.push({
        file,
        pointer,
        message: `eip155 caip2 "${network.caip2}" disagrees with networkRef ${network.networkRef} (expected "${expected}")`,
      });
    }
  } else if (network.family === 'tron') {
    if (bytes.length === 0 || bytes.length > 32 || bytes[0] === 0) {
      failures.push({
        file,
        pointer: `${basePointer}/networkRef`,
        message: 'tron networkRef must be a minimal big-endian positive chain ID (1..32 bytes, no leading 0x00)',
      });
      return failures;
    }
    let chainId = 0n;
    for (const byte of bytes) {
      chainId = (chainId << 8n) | BigInt(byte);
    }
    const expected = `tron:${chainId.toString(10)}`;
    if (network.caip2 !== expected) {
      failures.push({
        file,
        pointer,
        message: `tron caip2 "${network.caip2}" disagrees with networkRef ${network.networkRef} (expected "${expected}")`,
      });
    }
  } else if (network.family === 'solana') {
    if (bytes.length !== 32) {
      failures.push({
        file,
        pointer: `${basePointer}/networkRef`,
        message: `solana networkRef must be the 32-byte genesis hash (got ${String(bytes.length)} bytes)`,
      });
      return failures;
    }
    const expected = `solana:${encodeBase58(bytes).slice(0, 32)}`;
    if (network.caip2 !== expected) {
      failures.push({
        file,
        pointer,
        message: `solana caip2 "${network.caip2}" disagrees with networkRef ${network.networkRef} (expected "${expected}")`,
      });
    }
  } else if (network.family === 'tvm') {
    if (bytes.length !== 4) {
      failures.push({
        file,
        pointer: `${basePointer}/networkRef`,
        message: `tvm networkRef must be a 4-byte signed int32 global ID (got ${String(bytes.length)} bytes)`,
      });
      return failures;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const globalId = view.getInt32(0, false);
    const expected = `tvm:${String(globalId)}`;
    if (network.caip2 !== expected) {
      failures.push({
        file,
        pointer,
        message: `tvm caip2 "${network.caip2}" disagrees with networkRef ${network.networkRef} (expected "${expected}")`,
      });
    }
  } else if (network.family === 'sui') {
    if (bytes.length !== 4) {
      failures.push({
        file,
        pointer: `${basePointer}/networkRef`,
        message: `sui networkRef must be a 4-byte chain identifier (got ${String(bytes.length)} bytes)`,
      });
    }
    if (!/^sui:[a-z0-9-]+$/.test(network.caip2)) {
      failures.push({
        file,
        pointer,
        message: `sui caip2 "${network.caip2}" must match ^sui:[a-z0-9-]+$`,
      });
    }
  } else if (network.family === 'near') {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!/^[a-z0-9-]+$/.test(decoded)) {
      failures.push({
        file,
        pointer: `${basePointer}/networkRef`,
        message: `near networkRef must encode lowercase ASCII [a-z0-9-]+ (decoded "${decoded}")`,
      });
      return failures;
    }
    const expected = `near:${decoded}`;
    if (network.caip2 !== expected) {
      failures.push({
        file,
        pointer,
        message: `near caip2 "${network.caip2}" disagrees with networkRef ${network.networkRef} (expected "${expected}")`,
      });
    }
  }

  return failures;
}

function scanForbiddenRpcOrSecrets(
  value: unknown,
  file: string,
  pointer: string,
  insideAllowedUrlField: boolean,
): RegistryValidationFailure[] {
  const failures: RegistryValidationFailure[] = [];

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      failures.push(
        ...scanForbiddenRpcOrSecrets(
          value[i],
          file,
          `${pointer}/${String(i)}`,
          insideAllowedUrlField,
        ),
      );
    }
    return failures;
  }

  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const childPointer = `${pointer}/${key}`;
      if (FORBIDDEN_KEY_RE.test(key)) {
        failures.push({
          file,
          pointer: childPointer,
          message: `Forbidden RPC or secret-like field name "${key}" in canonical registry data`,
        });
      }
      const nextAllowed = insideAllowedUrlField || ALLOWED_URL_ANCESTOR_KEYS.has(key);
      failures.push(...scanForbiddenRpcOrSecrets(child, file, childPointer, nextAllowed));
    }
    return failures;
  }

  if (typeof value === 'string') {
    if (WS_URL_RE.test(value)) {
      failures.push({
        file,
        pointer: pointer.length > 0 ? pointer : '/',
        message: `WebSocket RPC URL "${value}" is forbidden in canonical registry data`,
      });
    } else if (HTTP_URL_RE.test(value) && !insideAllowedUrlField) {
      failures.push({
        file,
        pointer: pointer.length > 0 ? pointer : '/',
        message: `URL "${value}" is forbidden outside explorers or sources (RPC URLs belong in public-rpcs.json)`,
      });
    }
  }

  return failures;
}

function formatAjvErrors(errors: readonly ErrorObject[] | null | undefined, file: string): RegistryValidationFailure[] {
  if (errors === null || errors === undefined) {
    return [];
  }
  return errors.map((err) => {
    const pointer = err.instancePath.length > 0 ? err.instancePath : '/';
    let message = err.message ?? err.keyword;
    if (err.keyword === 'additionalProperties') {
      const prop = (err.params as { additionalProperty?: string }).additionalProperty;
      if (prop !== undefined) {
        message = `must NOT have additional property "${prop}"`;
      }
    } else if (err.keyword === 'propertyNames') {
      const prop = (err.params as { propertyName?: string }).propertyName;
      if (prop !== undefined) {
        message = `property name "${prop}" is not allowed (RPC URLs and key/secret fields are forbidden)`;
      }
    }
    return { file, pointer, message };
  });
}

export interface RegistryValidatorBundle {
  readonly validate: (kind: RegistryEntryKind, data: unknown, fileLabel: string) => RegistryValidationFailure[];
}

export function createRegistryValidators(): RegistryValidatorBundle {
  const dir = path.join(REPO_ROOT, 'registry', 'schema');
  const ajv = new Ajv2020({
    strict: true,
    allErrors: true,
    verbose: false,
  });
  addFormatsModule.default(ajv);

  const schemaFiles: readonly { kind: RegistryEntryKind; filename: string }[] = [
    { kind: 'network', filename: 'network.json' },
    { kind: 'asset', filename: 'asset.json' },
    { kind: 'scheme-deployment', filename: 'scheme-deployment.json' },
    { kind: 'webhook-signer', filename: 'webhook-signer.json' },
    { kind: 'config', filename: 'config.json' },
    { kind: 'snapshot', filename: 'snapshot.json' },
    { kind: 'public-rpcs', filename: 'public-rpcs.json' },
  ];

  const loaded = new Map<RegistryEntryKind, Record<string, unknown>>();
  for (const entry of schemaFiles) {
    const fullPath = path.join(dir, entry.filename);
    const schemaObj = JSON.parse(readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
    loaded.set(entry.kind, schemaObj);
    if (entry.kind !== 'snapshot') {
      ajv.addSchema(schemaObj);
    }
  }

  const compiled = new Map<RegistryEntryKind, ValidateFunction>();
  for (const entry of schemaFiles) {
    const schemaObj = loaded.get(entry.kind);
    if (schemaObj === undefined) {
      throw new Error(`Missing schema for ${entry.kind}`);
    }
    const id = schemaObj['$id'];
    const validator =
      entry.kind === 'snapshot' || entry.kind === 'config'
        ? ajv.compile(schemaObj)
        : typeof id === 'string'
          ? ajv.getSchema(id)
          : undefined;
    if (validator === undefined) {
      throw new Error(`Failed to compile schema ${entry.filename}`);
    }
    compiled.set(entry.kind, validator);
  }

  function validateSnapshotCrossRefs(snapshot: SnapshotShape, file: string): RegistryValidationFailure[] {
    const failures: RegistryValidationFailure[] = [];
    const seenNetworks = new Set<string>();
    const seenSlugs = new Set<string>();
    for (let i = 0; i < snapshot.networks.length; i += 1) {
      const net = snapshot.networks[i];
      if (net === undefined) continue;
      if (seenNetworks.has(net.caip2)) {
        failures.push({
          file,
          pointer: `/networks/${String(i)}/caip2`,
          message: `Duplicate network caip2 "${net.caip2}"`,
        });
      }
      seenNetworks.add(net.caip2);
      if (seenSlugs.has(net.slug)) {
        failures.push({
          file,
          pointer: `/networks/${String(i)}/slug`,
          message: `Duplicate network slug "${net.slug}"`,
        });
      }
      seenSlugs.add(net.slug);
      failures.push(...checkNetworkRefCaip2Consistency(net, file, `/networks/${String(i)}`));
    }

    const seenAssets = new Set<string>();
    for (let i = 0; i < snapshot.assets.length; i += 1) {
      const asset = snapshot.assets[i];
      if (asset === undefined) continue;
      if (seenAssets.has(asset.id)) {
        failures.push({
          file,
          pointer: `/assets/${String(i)}/id`,
          message: `Duplicate asset id "${asset.id}"`,
        });
      }
      seenAssets.add(asset.id);
      if (!seenNetworks.has(asset.network)) {
        failures.push({
          file,
          pointer: `/assets/${String(i)}/network`,
          message: `Asset references unknown network "${asset.network}"`,
        });
      }
    }

    const seenDeployments = new Set<string>();
    for (let i = 0; i < snapshot.schemeDeployments.length; i += 1) {
      const dep = snapshot.schemeDeployments[i];
      if (dep === undefined) continue;
      const key = `${dep.caip2}#${dep.scheme}`;
      if (seenDeployments.has(key)) {
        failures.push({
          file,
          pointer: `/schemeDeployments/${String(i)}`,
          message: `Duplicate schemeDeployment for "${key}"`,
        });
      }
      seenDeployments.add(key);
      if (!seenNetworks.has(dep.caip2)) {
        failures.push({
          file,
          pointer: `/schemeDeployments/${String(i)}/caip2`,
          message: `schemeDeployment references unknown network "${dep.caip2}"`,
        });
      }
    }

    const seenSigners = new Set<string>();
    for (let i = 0; i < snapshot.webhookSigners.length; i += 1) {
      const signer = snapshot.webhookSigners[i];
      if (signer === undefined) continue;
      const key = `${signer.environment}#${signer.address.toLowerCase()}`;
      if (seenSigners.has(key)) {
        failures.push({
          file,
          pointer: `/webhookSigners/${String(i)}/address`,
          message: `Duplicate webhookSigner "${signer.address}" in environment "${signer.environment}"`,
        });
      }
      seenSigners.add(key);
    }

    return failures;
  }

  return {
    validate(kind: RegistryEntryKind, data: unknown, fileLabel: string): RegistryValidationFailure[] {
      const validator = compiled.get(kind);
      if (validator === undefined) {
        return [{ file: fileLabel, pointer: '/', message: `Unknown registry entry kind "${kind}"` }];
      }

      const failures: RegistryValidationFailure[] = [];
      const ok = validator(data);
      if (!ok) {
        failures.push(...formatAjvErrors(validator.errors, fileLabel));
      }

      if (kind !== 'public-rpcs') {
        failures.push(...scanForbiddenRpcOrSecrets(data, fileLabel, '', false));
      }

      if (ok && kind === 'network') {
        failures.push(...checkNetworkRefCaip2Consistency(data as NetworkShape, fileLabel, ''));
      }

      if (ok && kind === 'scheme-deployment') {
        failures.push(...checkSuiDeploymentInvariants(data as SchemeDeploymentShape, fileLabel, ''));
      }

      if (ok && kind === 'snapshot') {
        failures.push(...validateSnapshotCrossRefs(data as SnapshotShape, fileLabel));
      }

      return failures;
    },
  };
}

const ALLOWED_DATA_FILES = new Set(['config.json', 'gas-profiles.json', 'public-rpcs.json']);
const TBD_RE = /^TBD-[A-Z]+-[0-9]{2}$/;

function checkFinalityInvariants(
  finality: {
    readonly kind: string;
    readonly value: string | number | null;
    readonly reorgWindow: number | string;
    readonly blockTimeMs?: number;
    readonly estimatedSeconds?: number;
  },
  file: string,
  basePtr: string,
): RegistryValidationFailure[] {
  const failures: RegistryValidationFailure[] = [];
  const { kind, value, reorgWindow, blockTimeMs, estimatedSeconds } = finality;
  if (kind === 'depth') {
    if (typeof value !== 'number') {
      failures.push({
        file,
        pointer: `${basePtr}/value`,
        message: 'depth finality requires a numeric integer value',
      });
    }
    if (typeof blockTimeMs !== 'number') {
      failures.push({
        file,
        pointer: `${basePtr}/blockTimeMs`,
        message: 'depth finality requires numeric blockTimeMs so estimatedSeconds can be derived',
      });
    }
    if (estimatedSeconds !== undefined) {
      failures.push({
        file,
        pointer: `${basePtr}/estimatedSeconds`,
        message: 'estimatedSeconds must be omitted on depth finality in config.json (it is derived from value * blockTimeMs)',
      });
    }
    if (typeof value === 'number' && typeof reorgWindow === 'number' && reorgWindow < value) {
      failures.push({
        file,
        pointer: `${basePtr}/reorgWindow`,
        message: `reorgWindow (${String(reorgWindow)}) must be >= depth value (${String(value)})`,
      });
    }
  } else if (!TBD_RE.test(kind) && typeof estimatedSeconds !== 'number') {
    failures.push({
      file,
      pointer: `${basePtr}/estimatedSeconds`,
      message: `finality kind "${kind}" requires numeric estimatedSeconds`,
    });
  }
  return failures;
}

function checkConfigInvariants(raw: RawRegistryConfig, file: string): RegistryValidationFailure[] {
  const failures: RegistryValidationFailure[] = [];
  const seenChainIds = new Set<string>();
  const seenSlugs = new Set<string>();
  const seenCaip2 = new Set<string>();
  const seenAssets = new Set<string>();
  const seenDeployments = new Set<string>();

  for (let ci = 0; ci < raw.chains.length; ci += 1) {
    const chain = raw.chains[ci];
    if (chain === undefined) continue;
    const chainPtr = `/chains/${String(ci)}`;

    if (seenChainIds.has(chain.id)) {
      failures.push({
        file,
        pointer: `${chainPtr}/id`,
        message: `Duplicate chain id "${chain.id}"`,
      });
    }
    seenChainIds.add(chain.id);

    failures.push(...checkFinalityInvariants(chain.finality, file, `${chainPtr}/finality`));

    for (let ni = 0; ni < chain.networks.length; ni += 1) {
      const net = chain.networks[ni];
      if (net === undefined) continue;
      const netPtr = `${chainPtr}/networks/${String(ni)}`;
      if (net.finality !== undefined) {
        failures.push(
          ...checkFinalityInvariants({ ...chain.finality, ...net.finality }, file, `${netPtr}/finality`),
        );
      }
      if (seenCaip2.has(net.caip2)) {
        failures.push({
          file,
          pointer: `${netPtr}/caip2`,
          message: `Duplicate network caip2 "${net.caip2}"`,
        });
      }
      seenCaip2.add(net.caip2);

      if (seenSlugs.has(net.slug)) {
        failures.push({
          file,
          pointer: `${netPtr}/slug`,
          message: `Duplicate network slug "${net.slug}"`,
        });
      }
      seenSlugs.add(net.slug);

      for (let di = 0; di < net.deployments.length; di += 1) {
        const dep = net.deployments[di];
        if (dep === undefined) continue;
        const key = `${net.caip2}#${String(dep['scheme'])}`;
        if (seenDeployments.has(key)) {
          failures.push({
            file,
            pointer: `${netPtr}/deployments/${String(di)}`,
            message: `Duplicate schemeDeployment for "${key}"`,
          });
        }
        seenDeployments.add(key);
      }

      for (let ai = 0; ai < net.assets.length; ai += 1) {
        const asset = net.assets[ai];
        if (asset === undefined) continue;
        const assetId = String(asset['id']);
        if (seenAssets.has(assetId)) {
          failures.push({
            file,
            pointer: `${netPtr}/assets/${String(ai)}/id`,
            message: `Duplicate asset id "${assetId}"`,
          });
        }
        seenAssets.add(assetId);
      }
    }
  }

  return failures;
}

export function validateRegistryDataDir(dataDir: string): RegistryValidationResult {
  const validators = createRegistryValidators();
  const checkedFiles = readdirSync(dataDir, { recursive: true, encoding: 'utf8' })
    .filter((file) => !file.startsWith('.'))
    .sort();

  const failures: RegistryValidationFailure[] = [];
  const validatedFiles: string[] = [];

  for (const file of checkedFiles) {
    if (ALLOWED_DATA_FILES.has(file)) {
      validatedFiles.push(file);
      continue;
    }
    if (file.endsWith('.json')) {
      failures.push({
        file,
        pointer: '/',
        message: 'is not allowed in registry/data/ (only config.json, gas-profiles.json, and public-rpcs.json are permitted)',
      });
    }
  }

  if (!validatedFiles.includes('config.json')) {
    failures.push({ file: 'config.json', pointer: '/', message: 'is missing from registry/data/' });
    return { checkedFiles: validatedFiles, failures };
  }

  const publicRpcsContent: unknown = validatedFiles.includes('public-rpcs.json')
    ? JSON.parse(readFileSync(path.join(dataDir, 'public-rpcs.json'), 'utf8'))
    : undefined;
  if (publicRpcsContent !== undefined) {
    failures.push(...validators.validate('public-rpcs', publicRpcsContent, 'public-rpcs.json'));
  }

  const rawConfig: unknown = JSON.parse(readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  const configErrors = validators.validate('config', rawConfig, 'config.json');
  failures.push(...configErrors);
  if (configErrors.length > 0) {
    return { checkedFiles: validatedFiles, failures };
  }

  const typedConfig = rawConfig as RawRegistryConfig;
  failures.push(...checkConfigInvariants(typedConfig, 'config.json'));

  const expanded = expandRegistryConfig(typedConfig);
  for (const { pointer, data } of expanded.networks) {
    failures.push(
      ...validators
        .validate('network', data, 'config.json')
        .map((failure) => ({ ...failure, pointer: `${pointer}${failure.pointer}` })),
    );
  }
  for (const { pointer, data } of expanded.assets) {
    failures.push(
      ...validators
        .validate('asset', data, 'config.json')
        .map((failure) => ({ ...failure, pointer: `${pointer}${failure.pointer}` })),
    );
  }
  for (const { pointer, data } of expanded.schemeDeployments) {
    failures.push(
      ...validators
        .validate('scheme-deployment', data, 'config.json')
        .map((failure) => ({ ...failure, pointer: `${pointer}${failure.pointer}` })),
    );
  }
  for (const { pointer, data } of expanded.webhookSigners) {
    failures.push(
      ...validators
        .validate('webhook-signer', data, 'config.json')
        .map((failure) => ({ ...failure, pointer: `${pointer}${failure.pointer}` })),
    );
  }

  return { checkedFiles: validatedFiles, failures };
}

export function validateRegistry(repoRoot = REPO_ROOT): RegistryValidationResult {
  const result = validateRegistryDataDir(path.join(repoRoot, 'registry', 'data'));
  return result.failures.length > 0
    ? result
    : { ...result, failures: checkSchemeDeployments(repoRoot) };
}

if (import.meta.main) {
  parseArgs({ options: {} });
  const { checkedFiles, failures } = validateRegistry();
  for (const { file, pointer, message } of failures) {
    console.error(`FAIL ${file} ${pointer}: ${message}`);
  }
  if (failures.length > 0) process.exitCode = 1;
  else console.log(`registry:validate OK (${String(checkedFiles.length)} files)`);
}
