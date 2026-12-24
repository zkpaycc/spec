import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  decodeRegistryTreasury,
  isImmutablePublish,
  type TransactionCommand,
} from './deposit-drivers/sui-anchor.ts';
import { graphql } from './deposit-drivers/sui-graphql.ts';
import type { DepositVectorFile } from './deposit-drivers/types.ts';
import { askEndpoints } from './json-rpc.ts';
import { bytesToHex, strip0x } from '../vectors/deposit/reference/derive.ts';

const EVM_SWEPT_TOPIC0 = `0x${bytesToHex(
  keccak_256(new TextEncoder().encode('Swept(address,address,uint256,uint256,bool)')),
)}`;
const EVM_TRANSFER_TOPIC0 = `0x${bytesToHex(
  keccak_256(new TextEncoder().encode('Transfer(address,address,uint256)')),
)}`;
const SOL_SWEPT_LOG_PREFIX = 'Program data: emtwYXkuc3dlcHQ=';

export async function verifyEip155File(
  file: DepositVectorFile,
  rpcUrls: readonly string[],
): Promise<void> {
  for (const c of file.cases) {
    if (c.anchorCheck.status !== 'verified' || c.deposit === null || c.provedBy === undefined) continue;
    const depositLower = c.deposit.toLowerCase();
    const depositTopic = `0x000000000000000000000000${depositLower.slice(2)}`;
    for (const proof of c.provedBy) {
      const receipt = await askEndpoints<{
        status: string;
        logs: readonly { address: string; topics: readonly string[] }[];
      } | null>(rpcUrls, 'eth_getTransactionReceipt', [proof.tx]);
      if (receipt === null || receipt.status !== '0x1') {
        throw new Error(`${file.network}/${c.name} ${proof.kind} tx ${proof.tx} failed or missing`);
      }
      if (proof.kind === 'payment') {
        const tx = await askEndpoints<{ to?: string | null; value?: string } | null>(
          rpcUrls,
          'eth_getTransactionByHash',
          [proof.tx],
        );
        const directNative =
          tx?.to?.toLowerCase() === depositLower && BigInt(tx.value ?? '0x0') > 0n;
        const erc20Credit = receipt.logs.some(
          (l) =>
            l.topics[0]?.toLowerCase() === EVM_TRANSFER_TOPIC0 &&
            l.topics[2]?.toLowerCase() === depositTopic,
        );
        if (!directNative && !erc20Credit) {
          throw new Error(`${file.network}/${c.name} payment tx ${proof.tx} did not credit ${c.deposit}`);
        }
      } else {
        const hasSwept = receipt.logs.some(
          (l) =>
            l.address.toLowerCase() === depositLower &&
            l.topics[0]?.toLowerCase() === EVM_SWEPT_TOPIC0,
        );
        if (!hasSwept) {
          throw new Error(`${file.network}/${c.name} sweep tx ${proof.tx} missing Swept log from ${c.deposit}`);
        }
      }
    }
  }
}

async function verifySolanaFile(file: DepositVectorFile, rpcUrls: readonly string[]): Promise<void> {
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
    for (const proof of c.provedBy) {
      const tx = await askEndpoints<{
        meta?: { err: unknown; logMessages?: readonly string[] } | null;
      } | null>(rpcUrls, 'getTransaction', [
        proof.tx,
        { commitment: 'confirmed', maxSupportedTransactionVersion: 0 },
      ]);
      if (tx === null || tx.meta === undefined || tx.meta === null || tx.meta.err !== null) {
        throw new Error(`${file.network}/${c.name} ${proof.kind} tx ${proof.tx} failed or missing`);
      }
      if (proof.kind === 'sweep') {
        const logs = tx.meta.logMessages ?? [];
        if (!logs.some((l) => l.startsWith(SOL_SWEPT_LOG_PREFIX))) {
          throw new Error(`${file.network}/${c.name} sweep tx ${proof.tx} missing zkpay.swept log`);
        }
      }
    }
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
    for (const proof of c.provedBy) {
      const liveTx = await graphql<{
        transaction: {
          effects?: {
            status?: string;
            events?: { nodes?: readonly { contents?: { type?: { repr?: string } } }[] };
          };
        } | null;
      }>(
        graphqlUrl,
        'query($d: String!) { transaction(digest: $d) { effects { status events(first: 20) { nodes { contents { type { repr } } } } } } }',
        { d: proof.tx },
      );
      if (liveTx.transaction?.effects?.status !== 'SUCCESS') {
        throw new Error(`${file.network}/${c.name} ${proof.kind} tx ${proof.tx} failed or missing`);
      }
      if (proof.kind === 'sweep') {
        const nodes = liveTx.transaction.effects.events?.nodes ?? [];
        if (!nodes.some((n) => n.contents?.type?.repr?.endsWith('::deposit::Swept') === true)) {
          throw new Error(`${file.network}/${c.name} sweep tx ${proof.tx} missing Swept event`);
        }
      }
    }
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
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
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

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === currentFile) {
  await main();
}
