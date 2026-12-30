import fs from 'node:fs';
import path from 'node:path';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  decodeRegistryTreasury,
  isImmutablePublish,
  type TransactionCommand,
} from './drivers/sui-anchor.ts';
import { graphql } from './drivers/sui-graphql.ts';
import type { DepositVectorCase, DepositVectorFile, ProofEntry } from './drivers/types.ts';
import { askEndpoints } from './json-rpc.ts';
import { bytesToHex, decodeReferenceId, encodeBase58, hexToBytes, strip0x } from './derive.ts';

const ASSET_TERM = 0x01;
const EVM_SWEPT = hashEvent('Swept(address,address,address,bytes32,uint256,uint256,bool)');
const EVM_RECEIVED = hashEvent('Received(address,address,address,uint256)');
const EVM_TRANSFER = hashEvent('Transfer(address,address,uint256)');
const SOLANA_DATA_PREFIX = 'Program data: ';
const SOLANA_SWEPT_TAG = Buffer.from('zkpay.swept').toString('base64');
const SUI_COIN = `0x${'2'.padStart(64, '0')}::sui::SUI`;

function hashEvent(signature: string): string {
  return `0x${bytesToHex(keccak_256(new TextEncoder().encode(signature)))}`;
}

/** As hex, or `undefined` for the coin of the network. */
function readAssetTerm({ id }: DepositVectorCase): string | undefined {
  return decodeReferenceId(id).terms.find(({ tag }) => tag === ASSET_TERM)?.value;
}

interface EvmLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
}

const toTopic = (address: string): string => `0x${strip0x(address).toLowerCase().padStart(64, '0')}`;

function findEvmLog(
  logs: readonly EvmLog[],
  contract: string,
  topics: readonly (string | undefined)[],
): EvmLog | undefined {
  return logs.find(
    (log) =>
      log.address.toLowerCase() === contract.toLowerCase() &&
      topics.every((topic, i) => topic === undefined || log.topics[i]?.toLowerCase() === topic),
  );
}

async function creditsEvmDeposit(
  logs: readonly EvmLog[],
  tx: string,
  deposit: string,
  token: string | undefined,
  rpcUrls: readonly string[],
): Promise<boolean> {
  if (token !== undefined) {
    const transfer = findEvmLog(logs, `0x${token}`, [EVM_TRANSFER, undefined, toTopic(deposit)]);
    return BigInt(transfer?.data ?? 0) > 0n;
  }
  const sent = await askEndpoints<{ readonly to?: string | null; readonly value?: string } | null>(
    rpcUrls,
    'eth_getTransactionByHash',
    [tx],
  );
  return sent?.to?.toLowerCase() === deposit.toLowerCase() && BigInt(sent.value ?? 0) > 0n;
}

async function verifyEvmProof(
  c: DepositVectorCase,
  { kind, tx }: ProofEntry,
  factory: string,
  rpcUrls: readonly string[],
): Promise<void> {
  const label = `${c.network}/${c.name} ${kind} tx ${tx}`;
  const deposit = String(c.deposit);
  const token = readAssetTerm(c);
  const receipt = await askEndpoints<{
    readonly status: string;
    readonly logs: readonly EvmLog[];
  } | null>(rpcUrls, 'eth_getTransactionReceipt', [tx]);
  if (receipt?.status !== '0x1') throw new Error(`${label} failed or missing`);
  if (kind === 'payment') {
    if (await creditsEvmDeposit(receipt.logs, tx, deposit, token, rpcUrls)) return;
    throw new Error(`${label} did not credit ${deposit}`);
  }
  const swept = [EVM_SWEPT, toTopic(deposit), toTopic(token ?? '0x0'), toTopic(c.destination)];
  if (findEvmLog(receipt.logs, factory, swept) === undefined) {
    throw new Error(`${label} has no Swept log for ${deposit}`);
  }
  // Only `payNative` logs `Received`, and it pays the destination without the deposit.
  if (findEvmLog(receipt.logs, factory, [EVM_RECEIVED, toTopic(deposit)]) !== undefined) {
    throw new Error(`${label} took nothing out of ${deposit}`);
  }
}

export async function verifyEip155File(
  file: DepositVectorFile,
  rpcUrls: readonly string[],
): Promise<void> {
  for (const c of file.cases) {
    if (c.anchorCheck.status !== 'verified' || c.deposit === null || c.provedBy === undefined) continue;
    for (const proof of c.provedBy) await verifyEvmProof(c, proof, file.anchor, rpcUrls);
  }
}

interface SolanaTokenBalance {
  readonly accountIndex: number;
  readonly uiTokenAmount: { readonly amount: string };
}

interface SolanaTransaction {
  readonly transaction: { readonly message: { readonly accountKeys: readonly string[] } };
  readonly meta: {
    readonly err: unknown;
    readonly logMessages?: readonly string[] | null;
    readonly preBalances: readonly number[];
    readonly postBalances: readonly number[];
    readonly preTokenBalances?: readonly SolanaTokenBalance[];
    readonly postTokenBalances?: readonly SolanaTokenBalance[];
    readonly loadedAddresses?: {
      readonly writable: readonly string[];
      readonly readonly: readonly string[];
    };
  } | null;
}

function readTokenAmount(balances: readonly SolanaTokenBalance[] | undefined, index: number): bigint {
  return BigInt(balances?.find((b) => b.accountIndex === index)?.uiTokenAmount.amount ?? 0);
}

/** In the asset of the case, so in its token account when it is a token. */
function changeOfSolanaDeposit({ transaction, meta }: SolanaTransaction, c: DepositVectorCase): bigint {
  const tokenAccount = c.extras?.['ata'];
  const { writable = [], readonly = [] } = meta?.loadedAddresses ?? {};
  const accounts = [...transaction.message.accountKeys, ...writable, ...readonly];
  const index = accounts.findIndex((key) => key === (tokenAccount ?? c.deposit));
  if (index === -1 || meta === null) return 0n;
  return tokenAccount === undefined
    ? BigInt(meta.postBalances[index] ?? 0) - BigInt(meta.preBalances[index] ?? 0)
    : readTokenAmount(meta.postTokenBalances, index) - readTokenAmount(meta.preTokenBalances, index);
}

/** Only what the program itself logged, because any program can log the same bytes. */
function listProgramData(logs: readonly string[], program: string): string[][] {
  const running: (string | undefined)[] = [];
  const records: string[][] = [];
  for (const line of logs) {
    const event = /^Program ([1-9A-HJ-NP-Za-km-z]+) (invoke|success|failed)\b/.exec(line);
    if (event?.[2] === 'invoke') running.push(event[1]);
    else if (event !== null) running.pop();
    else if (line.startsWith(SOLANA_DATA_PREFIX) && running.at(-1) === program) {
      records.push(line.slice(SOLANA_DATA_PREFIX.length).split(' '));
    }
  }
  return records;
}

function recordsSolanaSweep({ meta }: SolanaTransaction, c: DepositVectorCase, program: string): boolean {
  const toBase64 = (hex: string): string => Buffer.from(strip0x(hex), 'hex').toString('base64');
  return listProgramData(meta?.logMessages ?? [], program).some(
    ([tag, , , digest, destination]) =>
      tag === SOLANA_SWEPT_TAG &&
      digest === toBase64(c.digest) &&
      destination === toBase64(c.destination),
  );
}

async function verifySolanaProof(
  c: DepositVectorCase,
  { kind, tx }: ProofEntry,
  program: string,
  rpcUrls: readonly string[],
): Promise<void> {
  const label = `${c.network}/${c.name} ${kind} tx ${tx}`;
  const live = await askEndpoints<SolanaTransaction | null>(rpcUrls, 'getTransaction', [
    tx,
    { commitment: 'confirmed', maxSupportedTransactionVersion: 1 },
  ]);
  if (live?.meta?.err !== null) throw new Error(`${label} failed or missing`);
  const change = changeOfSolanaDeposit(live, c);
  if (kind === 'payment') {
    if (change > 0n) return;
    throw new Error(`${label} did not credit ${String(c.deposit)}`);
  }
  if (!recordsSolanaSweep(live, c, program)) {
    throw new Error(`${label} has no Swept record for ${String(c.deposit)}`);
  }
  if (change >= 0n) throw new Error(`${label} took nothing out of ${String(c.deposit)}`);
}

export async function verifySolanaFile(file: DepositVectorFile, rpcUrls: readonly string[]): Promise<void> {
  const liveGenesis = await askEndpoints<string>(rpcUrls, 'getGenesisHash', []);
  for (const c of file.cases) {
    if (c.chainRead !== undefined) {
      if (c.chainRead['getGenesisHash'] !== liveGenesis) {
        throw new Error(`${file.network}/${c.name} chainRead.getGenesisHash drifted`);
      }
      const accMap = c.chainRead['getAccountInfo'] as
        | Record<string, { owner: string; executable: boolean; dataBase64: string } | null>
        | undefined;
      for (const [addr, recorded] of Object.entries(accMap ?? {})) {
        const live = await askEndpoints<{
          value: { owner: string; executable: boolean; data: [string, string] } | null;
        }>(rpcUrls, 'getAccountInfo', [addr, { encoding: 'base64', commitment: 'confirmed' }]);
        if (recorded === null) {
          if (live.value !== null) {
            throw new Error(`${file.network}/${c.name} chainRead account ${addr} now exists`);
          }
        } else {
          if (
            live.value === null ||
            live.value.owner !== recorded.owner ||
            live.value.executable !== recorded.executable ||
            live.value.data[0] !== recorded.dataBase64
          ) {
            throw new Error(`${file.network}/${c.name} chainRead account ${addr} drifted`);
          }
        }
      }
    }

    if (c.anchorCheck.status !== 'verified' || c.deposit === null || c.provedBy === undefined) continue;
    const program = encodeBase58(hexToBytes(strip0x(file.anchor)));
    for (const proof of c.provedBy) await verifySolanaProof(c, proof, program, rpcUrls);
  }
}

interface RecordedSuiObject {
  readonly type?: string;
  readonly ownerType?: string;
  readonly contentsBase64?: string;
}

async function verifySuiObject(
  label: string,
  graphqlUrl: string,
  objectId: string,
  recorded: RecordedSuiObject | null,
  treasury: string,
): Promise<void> {
  const live = await graphql<{
    object: {
      owner?: { __typename?: string };
      asMoveObject?: { contents?: { type?: { repr?: string }; bcs?: string } };
    } | null;
  }>(
    graphqlUrl,
    'query($id: SuiAddress!) { object(address: $id) { owner { __typename } asMoveObject { contents { type { repr } bcs } } } }',
    { id: objectId },
  );
  if (recorded === null) {
    if (live.object !== null) throw new Error(`${label} chainRead object ${objectId} now exists`);
    return;
  }

  // A file without contentsBase64 comes from a package whose Registry holds only its id.
  const idOnly = Buffer.from(strip0x(objectId), 'hex').toString('base64');
  const contents = live.object?.asMoveObject?.contents;
  if (
    contents?.type?.repr !== recorded.type ||
    contents?.bcs !== (recorded.contentsBase64 ?? idOnly) ||
    live.object?.owner?.__typename !== recorded.ownerType
  ) {
    throw new Error(`${label} chainRead object ${objectId} drifted`);
  }
  if (recorded.contentsBase64 === undefined) return;

  const registryTreasury = decodeRegistryTreasury(Buffer.from(recorded.contentsBase64, 'base64'));
  if (registryTreasury !== treasury) {
    throw new Error(`${label} Registry ${objectId} pays the treasury ${registryTreasury}, not ${treasury}`);
  }
}

interface GraphqlCommand {
  readonly __typename: string;
  readonly function?: { readonly fullyQualifiedName: string };
  readonly arguments?: readonly { readonly cmd?: number }[];
}

function toTransactionCommand(command: GraphqlCommand): TransactionCommand {
  if (command.__typename === 'PublishCommand') return { kind: 'publish' };
  if (command.function === undefined) return { kind: 'other' };
  return {
    kind: 'move-call',
    target: command.function.fullyQualifiedName,
    argumentCommands: command.arguments?.map(({ cmd }) => cmd) ?? [],
  };
}

const PACKAGE_QUERY = `query($id: SuiAddress!) {
  object(address: $id) {
    asMovePackage { modules(first: 50) { nodes { name bytes } } }
    previousTransaction {
      kind {
        ... on ProgrammableTransaction {
          commands(first: 2) {
            pageInfo { hasNextPage }
            nodes {
              __typename
              ... on MoveCallCommand {
                function { fullyQualifiedName }
                arguments { ... on TxResult { cmd } }
              }
            }
          }
        }
      }
    }
  }
}`;

interface RecordedSuiPackage {
  readonly immutable?: boolean;
  readonly modulesBase64: Readonly<Record<string, string>>;
}

async function verifySuiPackage(
  label: string,
  graphqlUrl: string,
  packageId: string,
  recorded: RecordedSuiPackage,
): Promise<void> {
  const live = await graphql<{
    object: {
      asMovePackage?: { modules?: { nodes?: readonly { name: string; bytes: string }[] } };
      previousTransaction?: {
        kind?: {
          commands?: {
            pageInfo: { hasNextPage: boolean };
            nodes: readonly GraphqlCommand[];
          };
        };
      };
    } | null;
  }>(graphqlUrl, PACKAGE_QUERY, { id: packageId });
  const liveMod = live.object?.asMovePackage?.modules?.nodes?.find((m) => m.name === 'deposit');
  if (liveMod === undefined || liveMod.bytes !== recorded.modulesBase64['deposit']) {
    throw new Error(`${label} chainRead package ${packageId} drifted`);
  }
  const commands = live.object?.previousTransaction?.kind?.commands;
  if (
    commands?.pageInfo.hasNextPage !== false ||
    !isImmutablePublish(commands.nodes.map(toTransactionCommand))
  ) {
    throw new Error(`${label} package ${packageId} is not proven immutable by its publish`);
  }
}

const TRANSACTION_QUERY = `query($digest: String!) {
  transaction(digest: $digest) {
    effects {
      status
      balanceChanges(first: 50) { nodes { owner { address } coinType { repr } amount } }
      events(first: 20) { nodes { contents { type { repr } json } } }
    }
  }
}`;

interface GraphqlEffects {
  readonly status?: string;
  readonly balanceChanges?: {
    readonly nodes: readonly {
      readonly owner?: { readonly address: string };
      readonly coinType?: { readonly repr: string };
      readonly amount?: string;
    }[];
  };
  readonly events?: {
    readonly nodes: readonly {
      readonly contents?: {
        readonly type?: { readonly repr?: string };
        readonly json?: { readonly registry?: string; readonly deposit?: string };
      };
    }[];
  };
}

function changeOfSuiDeposit({ balanceChanges }: GraphqlEffects, c: DepositVectorCase): bigint {
  const term = readAssetTerm(c);
  const coin = term === undefined ? SUI_COIN : Buffer.from(term, 'hex').toString();
  const change = balanceChanges?.nodes.find(
    ({ owner, coinType }) => owner?.address === c.deposit && coinType?.repr === coin,
  );
  return BigInt(change?.amount ?? 0);
}

function recordsSuiSweep(
  { events }: GraphqlEffects,
  { deposit }: DepositVectorCase,
  registry: string,
  registryType: string | undefined,
): boolean {
  const swept = registryType?.replace(/::Registry$/, '::Swept');
  return (events?.nodes ?? []).some(
    ({ contents }) =>
      contents?.type?.repr === swept &&
      contents?.json?.registry === registry &&
      contents.json.deposit === deposit,
  );
}

async function verifySuiProof(
  c: DepositVectorCase,
  { kind, tx }: ProofEntry,
  registry: string,
  graphqlUrl: string,
): Promise<void> {
  const label = `${c.network}/${c.name} ${kind} tx ${tx}`;
  const { transaction } = await graphql<{
    transaction: { readonly effects?: GraphqlEffects } | null;
  }>(graphqlUrl, TRANSACTION_QUERY, { digest: tx });
  const effects = transaction?.effects;
  if (effects?.status !== 'SUCCESS') throw new Error(`${label} failed or missing`);
  const change = changeOfSuiDeposit(effects, c);
  if (kind === 'payment') {
    if (change > 0n) return;
    throw new Error(`${label} did not credit ${String(c.deposit)}`);
  }
  const objects = c.chainRead?.['getObject'] as Record<string, RecordedSuiObject | null> | undefined;
  if (!recordsSuiSweep(effects, c, registry, objects?.[registry]?.type)) {
    throw new Error(`${label} has no Swept event for ${String(c.deposit)}`);
  }
  if (change >= 0n) throw new Error(`${label} took nothing out of ${String(c.deposit)}`);
}

export async function verifySuiFile(
  file: DepositVectorFile,
  graphqlUrl: string,
  treasury: string,
): Promise<void> {
  const cidData = await graphql<{ chainIdentifier: string }>(graphqlUrl, 'query { chainIdentifier }');
  for (const c of file.cases) {
    if (c.chainRead !== undefined) {
      const label = `${file.network}/${c.name}`;
      if (c.chainRead['chainIdentifier'] !== cidData.chainIdentifier) {
        throw new Error(`${label} chainRead.chainIdentifier drifted`);
      }
      const objects = (c.chainRead['getObject'] ?? {}) as Record<string, RecordedSuiObject | null>;
      for (const [objectId, recorded] of Object.entries(objects)) {
        await verifySuiObject(label, graphqlUrl, objectId, recorded, treasury);
      }
      const packages = (c.chainRead['getPackage'] ?? {}) as Record<
        string,
        RecordedSuiPackage
      >;
      const recordsRegistryBytes = Object.values(objects).some(
        (object) => object?.contentsBase64 !== undefined,
      );
      for (const [packageId, recorded] of Object.entries(packages)) {
        if (recordsRegistryBytes && recorded.immutable !== true) {
          throw new Error(`${label} does not record package ${packageId} as immutable`);
        }
        await verifySuiPackage(label, graphqlUrl, packageId, recorded);
      }
    }

    if (c.anchorCheck.status !== 'verified' || c.provedBy === undefined) continue;
    for (const proof of c.provedBy) await verifySuiProof(c, proof, file.anchor, graphqlUrl);
  }
}

type RpcUrlsByNetwork = Readonly<Record<string, readonly string[]>>;

export function listEndpoints(
  network: string,
  overrides: Readonly<Record<string, string>>,
  publicUrls: RpcUrlsByNetwork,
): readonly [string, ...string[]] {
  const override = overrides[network];
  const [first, ...others] = override === undefined ? (publicUrls[network] ?? []) : [override];
  if (first === undefined) throw new Error(`No RPC URL available for ${network}`);
  return [first, ...others];
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const depositDir = path.join(repoRoot, 'vectors', 'deposit');

  const publicRpcs = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'registry', 'data', 'public-rpcs.json'), 'utf8'),
  ) as { readonly networks: RpcUrlsByNetwork };
  const envRpcs =
    process.env['DEPOSIT_VECTORS_RPC_URLS'] !== undefined &&
    process.env['DEPOSIT_VECTORS_RPC_URLS'].length > 0
      ? (JSON.parse(process.env['DEPOSIT_VECTORS_RPC_URLS']) as Record<string, string>)
      : {};

  const suiScheme = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'schemes', 'sui-1.json'), 'utf8'),
  ) as { readonly treasury: string };

  let verifiedFiles = 0;
  for (const entry of fs.readdirSync(depositDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'reference') continue;
    const sub = path.join(depositDir, entry.name);
    for (const f of fs.readdirSync(sub).filter((n) => n.endsWith('.json')).sort()) {
      const file = JSON.parse(fs.readFileSync(path.join(sub, f), 'utf8')) as DepositVectorFile;
      const rpcUrls = listEndpoints(file.network, envRpcs, publicRpcs.networks);
      if (file.scheme === 'eip155/1') {
        await verifyEip155File(file, rpcUrls);
      } else if (file.scheme === 'solana/1') {
        await verifySolanaFile(file, rpcUrls);
      } else if (file.scheme === 'sui/1') {
        await verifySuiFile(file, rpcUrls[0], suiScheme.treasury);
      }
      console.log(`  [PROOF OK] ${entry.name}/${f} (${String(file.cases.length)} cases)`);
      verifiedFiles += 1;
    }
  }
  console.log(`deposit:verify-proofs OK (${String(verifiedFiles)} file(s) verified live on-chain)`);
}

if (import.meta.main) {
  await main();
}
