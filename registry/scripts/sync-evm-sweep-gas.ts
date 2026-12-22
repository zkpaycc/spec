import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface AssetGasMeasurement {
  readonly firstExecGas: number;
  readonly firstTotalTxGas: number;
  readonly repeatExecGas: number;
  readonly repeatTotalTxGas: number;
  readonly marginalFirstGas: number;
  readonly marginalRepeatGas: number;
  readonly sweepThreshold: string;
}

interface NetworkGasMeasurement {
  readonly forkBlock: number;
  readonly hardforkProfile: string;
  readonly fees: {
    readonly eip1559: boolean;
    readonly l1FeeMethod: string;
    readonly l1FeeOracle?: string;
  };
  readonly capabilities: {
    readonly eip8037Rules: boolean;
    readonly eip7708Logs: number | null;
  };
  readonly l1DataBytes: number;
  readonly extraAssetGas: number;
  readonly assets: Readonly<Record<string, AssetGasMeasurement>>;
}

interface EvmSweepGasProbe {
  readonly measuredAt: string;
  readonly foundryVersion: string;
  readonly solcVersion: string;
  readonly networks: Readonly<Record<string, NetworkGasMeasurement>>;
}

export interface SyncEvmSweepGasOptions {
  readonly probePath?: string;
  readonly dataDir?: string;
  readonly check?: boolean;
}

export interface SyncEvmSweepGasResult {
  readonly updatedFiles: readonly string[];
  readonly checkedFiles: number;
}

function resolveRepoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function readJsonRecord(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

function deriveNetworkSweepGas(net: NetworkGasMeasurement): {
  readonly firstSweep: number;
  readonly repeatSweep: number;
  readonly extraAsset: number;
  readonly l1DataBytes: number;
} {
  const entries = Object.values(net.assets);
  if (entries.length === 0) {
    throw new Error('Network gas measurement must contain at least one asset entry');
  }
  const firstSweep = Math.max(...entries.map((e) => e.firstTotalTxGas));
  const repeatSweep = Math.max(...entries.map((e) => e.repeatTotalTxGas));
  return {
    firstSweep,
    repeatSweep,
    extraAsset: net.extraAssetGas,
    l1DataBytes: net.l1DataBytes,
  };
}

function writeIfChanged(filePath: string, nextObj: Record<string, unknown>, check: boolean): boolean {
  const prevText = fs.readFileSync(filePath, 'utf8');
  const nextText = `${JSON.stringify(nextObj, null, 2)}\n`;
  if (prevText === nextText) {
    return false;
  }
  if (!check) {
    fs.writeFileSync(filePath, nextText, 'utf8');
  }
  return true;
}

export function syncEvmSweepGas(options: SyncEvmSweepGasOptions = {}): SyncEvmSweepGasResult {
  const repoRoot = resolveRepoRoot();
  const probePath =
    options.probePath ?? path.join(repoRoot, 'registry', 'probes', 'evm-08-sweep-gas.json');
  const dataDir = options.dataDir ?? path.join(repoRoot, 'registry', 'data');
  const check = options.check ?? false;

  const probe = JSON.parse(fs.readFileSync(probePath, 'utf8')) as EvmSweepGasProbe;
  const updatedFiles: string[] = [];
  let checkedFiles = 0;

  const networksDir = path.join(dataDir, 'networks');
  const networkFiles = fs
    .readdirSync(networksDir)
    .filter((f) => f.startsWith('eip155-') && f.endsWith('.json'))
    .sort();

  for (const filename of networkFiles) {
    const filePath = path.join(networksDir, filename);
    const network = readJsonRecord(filePath);
    const caip2 = network['caip2'];
    if (typeof caip2 !== 'string') continue;

    const measured = probe.networks[caip2];
    if (measured === undefined) continue;

    checkedFiles += 1;
    const capabilities = {
      ...((network['capabilities'] as Record<string, unknown> | undefined) ?? {}),
      eip7708Logs: measured.capabilities.eip7708Logs,
      eip8037Rules: measured.capabilities.eip8037Rules,
    };
    const schemes = {
      ...((network['schemes'] as Record<string, unknown> | undefined) ?? {}),
      'eip155/1': {
        sweepGas: deriveNetworkSweepGas(measured),
      },
    };
    const sources = {
      ...((network['sources'] as Record<string, unknown> | undefined) ?? {}),
      sweepGas: `Measured on pinned fork block ${String(measured.forkBlock)} (${measured.hardforkProfile}) via contracts/evm/test/fork/SweepGasMeasure.t.sol (registry/probes/evm-08-sweep-gas.json)`,
    };

    const nextNetwork: Record<string, unknown> = {
      caip2: network['caip2'],
      family: network['family'],
      networkRef: network['networkRef'],
      name: network['name'],
      testnet: network['testnet'],
      ...(network['launchable'] !== undefined ? { launchable: network['launchable'] } : {}),
      finality: network['finality'],
      capabilities,
      fees: measured.fees,
      schemes,
      explorers: network['explorers'],
      sources,
    };

    if (writeIfChanged(filePath, nextNetwork, check)) {
      updatedFiles.push(path.relative(dataDir, filePath));
    }
  }

  const assetsDir = path.join(dataDir, 'assets');
  const assetFiles = fs
    .readdirSync(assetsDir)
    .filter((f) => f.startsWith('eip155-') && f.endsWith('.json'))
    .sort();

  for (const filename of assetFiles) {
    const filePath = path.join(assetsDir, filename);
    const asset = readJsonRecord(filePath);
    const networkId = asset['network'];
    const standard = asset['standard'];
    const symbol = asset['symbol'];
    if (typeof networkId !== 'string' || typeof standard !== 'string' || typeof symbol !== 'string') {
      continue;
    }

    const measuredNet = probe.networks[networkId];
    if (measuredNet === undefined) continue;

    const key = standard === 'native' ? 'native' : symbol;
    const measuredAsset = measuredNet.assets[key];
    if (measuredAsset === undefined) {
      throw new Error(`Missing gas measurement for ${networkId} asset "${key}" (${filename})`);
    }

    checkedFiles += 1;
    const nextAsset: Record<string, unknown> = {
      ...asset,
      sweepThreshold: measuredAsset.sweepThreshold,
      costInputs: {
        firstSweepGas: measuredAsset.firstTotalTxGas,
        repeatSweepGas: measuredAsset.repeatTotalTxGas,
        marginalFirstGas: measuredAsset.marginalFirstGas,
        marginalRepeatGas: measuredAsset.marginalRepeatGas,
        extraAssetGas: measuredNet.extraAssetGas,
        l1DataBytes: measuredNet.l1DataBytes,
      },
    };

    if (writeIfChanged(filePath, nextAsset, check)) {
      updatedFiles.push(path.relative(dataDir, filePath));
    }
  }

  return { updatedFiles, checkedFiles };
}

function runCli(): void {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const unknown = args.filter((a) => a !== '--check');
  if (unknown.length > 0) {
    throw new Error(`Unknown argument(s): ${unknown.join(', ')}`);
  }

  const result = syncEvmSweepGas({ check });
  if (check && result.updatedFiles.length > 0) {
    console.error(
      `sync-evm-sweep-gas --check failed; out-of-date files:\n  - ${result.updatedFiles.join('\n  - ')}`,
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    check
      ? `sync-evm-sweep-gas OK (${String(result.checkedFiles)} file(s) match registry/probes/evm-08-sweep-gas.json)`
      : `sync-evm-sweep-gas wrote ${String(result.updatedFiles.length)} of ${String(result.checkedFiles)} file(s)`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
const entryArg = process.argv[1];
if (entryArg !== undefined && path.resolve(entryArg) === currentFile) {
  runCli();
}
