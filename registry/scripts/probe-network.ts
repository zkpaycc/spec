import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Read-only network and asset probe script for `ARCH-03` (extensible per family for `ARCH-06` / `ARCH-07`).
 * Never broadcasts transactions. Reads:
 * - eip155: eth_chainId, Nick's proxy runtime bytecode, eth_estimateGas to a never-used address (EIP-8037),
 *           EIP-7708 system-address Transfer logs at head, and ERC-20 decimals() for every listed asset.
 * - solana: getGenesisHash, and parsed mint decimals + token program owner for every SPL asset.
 * - sui:    suix_getChainIdentifier (or GraphQL chainIdentifier), and suix_getCoinMetadata decimals for every coin.
 */

const NICKS_PROXY_ADDRESS = '0x4e59b44847b379578588920cA78FbF26c0B4956C';
const NICKS_PROXY_RUNTIME =
  '0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3';
const EIP7708_SYSTEM_ADDRESS = '0xfffffffffffffffffffffffffffffffffffffffe';
const ERC20_TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ERC20_DECIMALS_SELECTOR = '0x313ce567';
// Deterministic never-used target address for read-only eth_estimateGas EIP-8037 check
const FRESH_PROBE_TARGET = '0x7a6b70617970726f626566726573683030303031';
const DEAD_SENDER = '0x000000000000000000000000000000000000dEaD';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_MAP = new Map(BASE58_ALPHABET.split('').map((c, i) => [c, i]));

interface PublicRpcsFile {
  readonly networks: Readonly<Record<string, readonly string[]>>;
}

interface NetworkFile {
  readonly caip2: string;
  readonly family: string;
  readonly networkRef: string;
  readonly name: string;
  readonly testnet: boolean;
  readonly capabilities: {
    readonly eip7708Logs?: number | null | string;
    readonly eip8037Rules?: boolean | string;
    readonly nickProxy?: string;
    readonly [k: string]: unknown;
  };
}

interface AssetFile {
  readonly id: string;
  readonly network: string;
  readonly standard: string;
  readonly contract: string | null;
  readonly tokenProgram?: string;
  readonly decimals: number;
  readonly symbol: string;
}

export interface AssetProbeResult {
  readonly id: string;
  readonly symbol: string;
  readonly contract: string;
  readonly expectedDecimals: number;
  readonly observedDecimals: number;
  readonly tokenProgram?: string;
  readonly match: boolean;
}

export interface NetworkProbeResult {
  readonly caip2: string;
  readonly family: string;
  readonly rpcUsed: string;
  readonly probedAt: string;
  readonly networkRef: string;
  readonly observedNetworkRef: string;
  readonly networkRefMatch: boolean;
  readonly headHeight?: number;
  readonly nickProxy?: 'present' | 'installable' | 'blocked';
  readonly nickProxyCodeLength?: number;
  readonly freshSendEstimateGas?: number;
  readonly eip8037Rules?: boolean;
  readonly eip7708HeadLogCount?: number;
  readonly assets: readonly AssetProbeResult[];
  readonly discrepancies: readonly string[];
}

function decodeBase58(input: string): Uint8Array {
  let num = 0n;
  for (const ch of input) {
    const digit = BASE58_MAP.get(ch);
    if (digit === undefined) throw new Error(`Invalid base58 char: ${ch}`);
    num = num * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  for (const ch of input) {
    if (ch === '1') leadingZeros += 1;
    else break;
  }
  return Uint8Array.from([...new Array<number>(leadingZeros).fill(0), ...bytes]);
}

function bytesToHex(bytes: Uint8Array): string {
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function bigintToMinimalHex(val: bigint): string {
  const hex = val.toString(16);
  return `0x${hex.length % 2 === 0 ? hex : `0${hex}`}`;
}

async function jsonRpc(url: string, method: string, params: readonly unknown[]): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, 12_000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${String(res.status)} from ${url}`);
    }
    const body = (await res.json()) as { result?: unknown; error?: { message?: string; code?: number } };
    if (body.error !== undefined) {
      throw new Error(`RPC error (${String(body.error.code ?? '')}): ${body.error.message ?? 'unknown'}`);
    }
    return body.result;
  } finally {
    clearTimeout(timer);
  }
}

async function callFirstWorkingRpc<T>(
  urls: readonly string[],
  fn: (url: string) => Promise<T>,
): Promise<{ readonly url: string; readonly value: T }> {
  const errors: string[] = [];
  for (const url of urls) {
    try {
      const value = await fn(url);
      return { url, value };
    } catch (err: unknown) {
      errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`All RPCs failed:\n  ${errors.join('\n  ')}`);
}

async function probeEip155(
  net: NetworkFile,
  assets: readonly AssetFile[],
  rpcs: readonly string[],
): Promise<NetworkProbeResult> {
  const { url, value } = await callFirstWorkingRpc(rpcs, async (rpc) => {
    const chainIdHex = (await jsonRpc(rpc, 'eth_chainId', [])) as string;
    const headHex = (await jsonRpc(rpc, 'eth_blockNumber', [])) as string;
    const nickCode = ((await jsonRpc(rpc, 'eth_getCode', [NICKS_PROXY_ADDRESS, 'latest'])) as string).toLowerCase();

    // Estimate 1-wei plain send to a fresh address (try DEAD_SENDER, fallback to no-from if sender has 0 balance).
    let estimateGas: number | undefined;
    for (const txObj of [
      { from: DEAD_SENDER, to: FRESH_PROBE_TARGET, value: '0x1' },
      { to: FRESH_PROBE_TARGET, value: '0x0' },
    ]) {
      try {
        const estHex = (await jsonRpc(rpc, 'eth_estimateGas', [txObj])) as string;
        estimateGas = Number.parseInt(estHex, 16);
        break;
      } catch {
        // try next form
      }
    }
    // Also try with state override on a funded scratch sender if 0x1 failed due to insufficient funds.
    if (estimateGas === undefined || estimateGas === 21_000) {
      try {
        const estHex = (await jsonRpc(rpc, 'eth_estimateGas', [
          { from: DEAD_SENDER, to: FRESH_PROBE_TARGET, value: '0x1' },
          'latest',
          { [DEAD_SENDER]: { balance: '0xde0b6b3a7640000' } },
        ])) as string;
        estimateGas = Number.parseInt(estHex, 16);
      } catch {
        // state override optional on some RPCs
      }
    }

    const headHeight = Number.parseInt(headHex, 16);
    let eip7708HeadLogCount: number;
    try {
      const fromHex = `0x${Math.max(0, headHeight - 2).toString(16)}`;
      const logs = (await jsonRpc(rpc, 'eth_getLogs', [
        {
          address: EIP7708_SYSTEM_ADDRESS,
          topics: [ERC20_TRANSFER_TOPIC],
          fromBlock: fromHex,
          toBlock: headHex,
        },
      ])) as unknown[];
      eip7708HeadLogCount = Array.isArray(logs) ? logs.length : 0;
    } catch {
      eip7708HeadLogCount = 0;
    }

    let eip7708ActivationConfirmed: boolean | undefined;
    if (typeof net.capabilities.eip7708Logs === 'number') {
      const act = net.capabilities.eip7708Logs;
      const beforeHex = `0x${Math.max(0, act - 1).toString(16)}`;
      const atHex = `0x${act.toString(16)}`;
      const beforeLogs = (await jsonRpc(rpc, 'eth_getLogs', [
        { address: EIP7708_SYSTEM_ADDRESS, topics: [ERC20_TRANSFER_TOPIC], fromBlock: beforeHex, toBlock: beforeHex },
      ])) as unknown[];
      const atLogs = (await jsonRpc(rpc, 'eth_getLogs', [
        { address: EIP7708_SYSTEM_ADDRESS, topics: [ERC20_TRANSFER_TOPIC], fromBlock: atHex, toBlock: atHex },
      ])) as unknown[];
      eip7708ActivationConfirmed =
        Array.isArray(beforeLogs) && beforeLogs.length === 0 && Array.isArray(atLogs) && atLogs.length > 0;
    }

    const assetResults: AssetProbeResult[] = [];
    for (const asset of assets) {
      if (asset.contract === null) continue;
      const decHex = (await jsonRpc(rpc, 'eth_call', [
        { to: asset.contract, data: ERC20_DECIMALS_SELECTOR },
        'latest',
      ])) as string;
      const observedDecimals = Number(BigInt(decHex));
      assetResults.push({
        id: asset.id,
        symbol: asset.symbol,
        contract: asset.contract,
        expectedDecimals: asset.decimals,
        observedDecimals,
        match: observedDecimals === asset.decimals,
      });
    }

    return {
      chainIdHex,
      headHeight,
      nickCode,
      estimateGas: estimateGas ?? 21_000,
      eip7708HeadLogCount,
      eip7708ActivationConfirmed,
      assetResults,
    };
  });

  const observedRef = bigintToMinimalHex(BigInt(value.chainIdHex));
  const nickProxy: 'present' | 'installable' | 'blocked' =
    value.nickCode === NICKS_PROXY_RUNTIME
      ? 'present'
      : value.estimateGas >= 180_000
        ? 'blocked'
        : 'installable';
  const eip8037Rules = value.estimateGas >= 180_000;
  const discrepancies: string[] = [];

  if (observedRef !== net.networkRef) {
    discrepancies.push(`networkRef mismatch: file=${net.networkRef}, rpc=${observedRef}`);
  }
  if (net.capabilities.nickProxy !== undefined && net.capabilities.nickProxy !== nickProxy) {
    discrepancies.push(`nickProxy mismatch: file=${net.capabilities.nickProxy}, rpc=${nickProxy}`);
  }
  if (
    typeof net.capabilities.eip8037Rules === 'boolean' &&
    net.capabilities.eip8037Rules !== eip8037Rules
  ) {
    discrepancies.push(
      `eip8037Rules mismatch: file=${String(net.capabilities.eip8037Rules)}, rpc=${String(eip8037Rules)} (estimateGas=${String(value.estimateGas)})`,
    );
  }
  if (value.eip7708ActivationConfirmed === false) {
    discrepancies.push(
      `eip7708Logs activation block ${String(net.capabilities.eip7708Logs)} did not match (expected 0 logs before, >0 logs at block)`,
    );
  }
  if (net.capabilities.eip7708Logs === null && value.eip7708HeadLogCount > 0) {
    discrepancies.push(
      `eip7708Logs is null in file, but ${String(value.eip7708HeadLogCount)} EIP-7708 logs observed at head`,
    );
  }
  for (const a of value.assetResults) {
    if (!a.match) {
      discrepancies.push(
        `asset ${a.id} decimals mismatch: file=${String(a.expectedDecimals)}, rpc=${String(a.observedDecimals)}`,
      );
    }
  }

  return {
    caip2: net.caip2,
    family: net.family,
    rpcUsed: url,
    probedAt: new Date().toISOString(),
    networkRef: net.networkRef,
    observedNetworkRef: observedRef,
    networkRefMatch: observedRef === net.networkRef,
    headHeight: value.headHeight,
    nickProxy,
    nickProxyCodeLength: (value.nickCode.length - 2) / 2,
    freshSendEstimateGas: value.estimateGas,
    eip8037Rules,
    eip7708HeadLogCount: value.eip7708HeadLogCount,
    assets: value.assetResults,
    discrepancies,
  };
}

async function probeSolana(
  net: NetworkFile,
  assets: readonly AssetFile[],
  rpcs: readonly string[],
): Promise<NetworkProbeResult> {
  const { url, value } = await callFirstWorkingRpc(rpcs, async (rpc) => {
    const genesisHash = (await jsonRpc(rpc, 'getGenesisHash', [])) as string;
    const slot = (await jsonRpc(rpc, 'getSlot', [])) as number;
    const assetResults: AssetProbeResult[] = [];
    for (const asset of assets) {
      if (asset.contract === null) continue;
      const acct = (await jsonRpc(rpc, 'getAccountInfo', [
        asset.contract,
        { encoding: 'jsonParsed' },
      ])) as {
        value: {
          owner: string;
          data: { parsed: { info: { decimals: number } } };
        } | null;
      };
      if (acct.value === null) {
        throw new Error(`Solana mint ${asset.contract} not found on ${rpc}`);
      }
      const observedDecimals = acct.value.data.parsed.info.decimals;
      const ownerMatch = asset.tokenProgram === undefined || acct.value.owner === asset.tokenProgram;
      assetResults.push({
        id: asset.id,
        symbol: asset.symbol,
        contract: asset.contract,
        expectedDecimals: asset.decimals,
        observedDecimals,
        tokenProgram: acct.value.owner,
        match: observedDecimals === asset.decimals && ownerMatch,
      });
    }
    return { genesisHash, slot, assetResults };
  });

  const observedRef = bytesToHex(decodeBase58(value.genesisHash));
  const discrepancies: string[] = [];
  if (observedRef !== net.networkRef) {
    discrepancies.push(`networkRef mismatch: file=${net.networkRef}, rpc=${observedRef}`);
  }
  for (const a of value.assetResults) {
    if (!a.match) {
      discrepancies.push(`asset ${a.id} decimals/program mismatch`);
    }
  }

  return {
    caip2: net.caip2,
    family: net.family,
    rpcUsed: url,
    probedAt: new Date().toISOString(),
    networkRef: net.networkRef,
    observedNetworkRef: observedRef,
    networkRefMatch: observedRef === net.networkRef,
    headHeight: value.slot,
    assets: value.assetResults,
    discrepancies,
  };
}

async function suiGraphql(url: string, query: string): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, 12_000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${String(res.status)} from ${url}`);
    }
    const body = (await res.json()) as {
      data?: Record<string, unknown>;
      errors?: Array<{ message?: string }>;
    };
    if (body.errors !== undefined && body.errors.length > 0) {
      throw new Error(`GraphQL error: ${body.errors.map((e) => e.message ?? 'unknown').join('; ')}`);
    }
    if (body.data === undefined) {
      throw new Error(`GraphQL empty data from ${url}`);
    }
    return body.data;
  } finally {
    clearTimeout(timer);
  }
}

async function probeSui(
  net: NetworkFile,
  assets: readonly AssetFile[],
  rpcs: readonly string[],
): Promise<NetworkProbeResult> {
  const graphqlRpcs = rpcs.filter((u) => u.includes('graphql'));
  const targets = graphqlRpcs.length > 0 ? graphqlRpcs : rpcs;
  const { url, value } = await callFirstWorkingRpc(targets, async (rpc) => {
    const headData = await suiGraphql(
      rpc,
      '{ chainIdentifier checkpoint { sequenceNumber } }',
    );
    const chainIdRaw = headData['chainIdentifier'];
    if (typeof chainIdRaw !== 'string') {
      throw new Error(`Unexpected chainIdentifier from ${rpc}`);
    }
    const checkpointObj = headData['checkpoint'] as { sequenceNumber?: number } | undefined;
    const checkpoint = checkpointObj?.sequenceNumber ?? 0;

    // Sui GraphQL chainIdentifier is the 32-byte base58 genesis checkpoint digest;
    // the 4-byte networkRef is its first 4 bytes (or 8-hex directly if returned in hex).
    const observedRef = /^[0-9a-fA-F]{8}$/.test(chainIdRaw)
      ? `0x${chainIdRaw.toLowerCase()}`
      : bytesToHex(decodeBase58(chainIdRaw).slice(0, 4));

    const assetResults: AssetProbeResult[] = [];
    for (const asset of assets) {
      if (asset.contract === null) continue;
      const escapedType = JSON.stringify(asset.contract);
      const coinData = await suiGraphql(
        rpc,
        `{ coinMetadata(coinType: ${escapedType}) { decimals symbol } }`,
      );
      const meta = coinData['coinMetadata'] as { decimals?: number } | null | undefined;
      if (meta === null || meta === undefined || typeof meta.decimals !== 'number') {
        throw new Error(`Sui coinMetadata not found for ${asset.contract}`);
      }
      assetResults.push({
        id: asset.id,
        symbol: asset.symbol,
        contract: asset.contract,
        expectedDecimals: asset.decimals,
        observedDecimals: meta.decimals,
        match: meta.decimals === asset.decimals,
      });
    }
    return { observedRef, checkpoint, assetResults };
  });

  const discrepancies: string[] = [];
  if (value.observedRef !== net.networkRef) {
    discrepancies.push(`networkRef mismatch: file=${net.networkRef}, rpc=${value.observedRef}`);
  }
  for (const a of value.assetResults) {
    if (!a.match) {
      discrepancies.push(
        `asset ${a.id} decimals mismatch: file=${String(a.expectedDecimals)}, rpc=${String(a.observedDecimals)}`,
      );
    }
  }

  return {
    caip2: net.caip2,
    family: net.family,
    rpcUsed: url,
    probedAt: new Date().toISOString(),
    networkRef: net.networkRef,
    observedNetworkRef: value.observedRef,
    networkRefMatch: value.observedRef === net.networkRef,
    headHeight: value.checkpoint,
    assets: value.assetResults,
    discrepancies,
  };
}

type FamilyProber = (
  net: NetworkFile,
  assets: readonly AssetFile[],
  rpcs: readonly string[],
) => Promise<NetworkProbeResult>;

const FAMILY_PROBERS: Readonly<Record<string, FamilyProber>> = {
  eip155: probeEip155,
  solana: probeSolana,
  sui: probeSui,
};

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const checkOnly = args.includes('--check');
  const writeProbes = args.includes('--write');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const dataDir = path.join(repoRoot, 'registry', 'data');
  const probesDir = path.join(repoRoot, 'registry', 'probes');

  const publicRpcs = JSON.parse(
    fs.readFileSync(path.join(dataDir, 'public-rpcs.json'), 'utf8'),
  ) as PublicRpcsFile;

  const networksDir = path.join(dataDir, 'networks');
  const assetsDir = path.join(dataDir, 'assets');
  const networks = fs
    .readdirSync(networksDir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(networksDir, f), 'utf8')) as NetworkFile);
  const allAssets = fs.existsSync(assetsDir)
    ? fs
        .readdirSync(assetsDir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((f) => JSON.parse(fs.readFileSync(path.join(assetsDir, f), 'utf8')) as AssetFile)
    : [];

  const results: NetworkProbeResult[] = [];
  let failureCount = 0;

  for (const net of networks) {
    const prober = FAMILY_PROBERS[net.family];
    if (prober === undefined) {
      console.log(`SKIP ${net.caip2} (no prober yet for family ${net.family})`);
      continue;
    }
    const rpcs = publicRpcs.networks[net.caip2];
    if (rpcs === undefined || rpcs.length === 0) {
      throw new Error(`No public RPCs configured in public-rpcs.json for ${net.caip2}`);
    }
    const netAssets = allAssets.filter((a) => a.network === net.caip2);
    const res = await prober(net, netAssets, rpcs);
    results.push(res);

    const status = res.discrepancies.length === 0 ? 'OK' : 'DIFF';
    const extra =
      res.family === 'eip155'
        ? ` nickProxy=${String(res.nickProxy)} eip8037=${String(res.eip8037Rules)} estGas=${String(res.freshSendEstimateGas)} eip7708Logs=${String(res.eip7708HeadLogCount)}`
        : '';
    console.log(
      `${status} ${res.caip2} (${res.rpcUsed}) ref=${res.observedNetworkRef} assets=${String(res.assets.length)}${extra}`,
    );
    for (const d of res.discrepancies) {
      console.error(`  ! ${d}`);
      failureCount += 1;
    }
  }

  // Control assertion (ARCH-03): Sepolia MUST report eip8037Rules: true and at least one non-Glamsterdam chain false.
  const sepolia = results.find((r) => r.caip2 === 'eip155:11155111');
  const nonGlamsterdam = results.find((r) => r.family === 'eip155' && r.eip8037Rules === false);
  if (sepolia !== undefined && sepolia.eip8037Rules !== true) {
    console.error(
      `FAIL control check: Sepolia eip8037Rules=${String(sepolia.eip8037Rules)} (estimateGas=${String(sepolia.freshSendEstimateGas)}), expected true`,
    );
    failureCount += 1;
  }
  if (sepolia !== undefined && nonGlamsterdam === undefined) {
    console.error('FAIL control check: no non-Glamsterdam EVM chain reported eip8037Rules=false');
    failureCount += 1;
  }

  if (writeProbes) {
    fs.mkdirSync(probesDir, { recursive: true });
    fs.writeFileSync(
      path.join(probesDir, 'launch-networks.json'),
      `${JSON.stringify({ probedAt: new Date().toISOString(), networks: results }, null, 2)}\n`,
      'utf8',
    );
    console.log(`Wrote ${path.join(probesDir, 'launch-networks.json')}`);
  }

  if (checkOnly && failureCount > 0) {
    process.exitCode = 1;
  }
}

const currentFile = fileURLToPath(import.meta.url);
const entryArg = process.argv[1];
if (entryArg !== undefined && path.resolve(entryArg) === currentFile) {
  await runCli();
}
