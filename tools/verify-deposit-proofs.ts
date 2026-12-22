import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak_256 } from '@noble/hashes/sha3.js';
import type { DepositVectorFile } from './deposit-drivers/types.ts';
import { bytesToHex } from '../vectors/deposit/reference/derive.ts';

const EVM_SWEPT_TOPIC0 = `0x${bytesToHex(
  keccak_256(new TextEncoder().encode('Swept(address,address,uint256,uint256,bool)')),
)}`;
const EVM_TRANSFER_TOPIC0 = `0x${bytesToHex(
  keccak_256(new TextEncoder().encode('Transfer(address,address,uint256)')),
)}`;
const SOL_SWEPT_LOG_PREFIX = 'Program data: emtwYXkuc3dlcHQ=';

async function jsonRpc<T>(url: string, method: string, params: readonly unknown[] = []): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`HTTP ${String(res.status)} on ${method} (${url})`);
  const body = (await res.json()) as { result?: T; error?: { message?: string } };
  if (body.error !== undefined) throw new Error(`${method} error: ${body.error.message ?? 'unknown'}`);
  if (body.result === undefined) throw new Error(`${method} returned undefined`);
  return body.result;
}

async function graphql<T>(
  url: string,
  query: string,
  variables: Readonly<Record<string, unknown>> = {},
): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`HTTP ${String(res.status)} on GraphQL (${url})`);
  const body = (await res.json()) as { data?: T; errors?: readonly { message?: string }[] };
  if (body.errors !== undefined && body.errors.length > 0) {
    throw new Error(body.errors.map((e) => e.message ?? 'GraphQL error').join('; '));
  }
  if (body.data === undefined) throw new Error('Empty GraphQL data');
  return body.data;
}

async function verifyEip155File(file: DepositVectorFile, rpcUrl: string): Promise<void> {
  for (const c of file.cases) {
    if (c.anchorCheck.status !== 'verified' || c.deposit === null || c.provedBy === undefined) continue;
    const depositLower = c.deposit.toLowerCase();
    const depositTopic = `0x000000000000000000000000${depositLower.slice(2)}`;
    for (const proof of c.provedBy) {
      const receipt = await jsonRpc<{
        status: string;
        logs: readonly { address: string; topics: readonly string[] }[];
      } | null>(rpcUrl, 'eth_getTransactionReceipt', [proof.tx]);
      if (receipt === null || receipt.status !== '0x1') {
        throw new Error(`${file.network}/${c.name} ${proof.kind} tx ${proof.tx} failed or missing`);
      }
      if (proof.kind === 'payment') {
        const tx = await jsonRpc<{ to?: string | null; value?: string } | null>(
          rpcUrl,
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

async function verifySolanaFile(file: DepositVectorFile, rpcUrl: string): Promise<void> {
  const liveGenesis = await jsonRpc<string>(rpcUrl, 'getGenesisHash', []);
  for (const c of file.cases) {
    if (c.chainRead !== undefined) {
      if (c.chainRead['getGenesisHash'] !== liveGenesis) {
        throw new Error(`${file.network}/${c.name} chainRead.getGenesisHash drifted`);
      }
      const accMap = c.chainRead['getAccountInfo'] as
        | Record<string, { owner: string; executable: boolean; dataBase64: string } | null>
        | undefined;
      for (const [addr, recorded] of Object.entries(accMap ?? {})) {
        const live = await jsonRpc<{
          value: { owner: string; executable: boolean; data: [string, string] } | null;
        }>(rpcUrl, 'getAccountInfo', [addr, { encoding: 'base64', commitment: 'confirmed' }]);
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
      const tx = await jsonRpc<{
        meta?: { err: unknown; logMessages?: readonly string[] } | null;
      } | null>(rpcUrl, 'getTransaction', [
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

async function verifySuiFile(file: DepositVectorFile, graphqlUrl: string): Promise<void> {
  const cidData = await graphql<{ chainIdentifier: string }>(graphqlUrl, 'query { chainIdentifier }');
  for (const c of file.cases) {
    if (c.chainRead !== undefined) {
      if (c.chainRead['chainIdentifier'] !== cidData.chainIdentifier) {
        throw new Error(`${file.network}/${c.name} chainRead.chainIdentifier drifted`);
      }
      const objMap = c.chainRead['getObject'] as
        | Record<string, { type?: string; ownerType?: string } | null>
        | undefined;
      for (const [objId, recorded] of Object.entries(objMap ?? {})) {
        const live = await graphql<{
          object: {
            owner?: { __typename?: string };
            asMoveObject?: { contents?: { type?: { repr?: string } } };
          } | null;
        }>(
          graphqlUrl,
          'query($id: SuiAddress!) { object(address: $id) { owner { __typename } asMoveObject { contents { type { repr } } } } }',
          { id: objId },
        );
        if (recorded === null) {
          if (live.object !== null) {
            throw new Error(`${file.network}/${c.name} chainRead object ${objId} now exists`);
          }
        } else if (
          live.object === null ||
          live.object.asMoveObject?.contents?.type?.repr !== recorded.type ||
          live.object.owner?.__typename !== recorded.ownerType
        ) {
          throw new Error(`${file.network}/${c.name} chainRead object ${objId} drifted`);
        }
      }
      const pkgMap = c.chainRead['getPackage'] as
        | Record<string, { modulesBase64: Record<string, string> }>
        | undefined;
      for (const [pkgId, recorded] of Object.entries(pkgMap ?? {})) {
        const live = await graphql<{
          object: {
            asMovePackage?: { modules?: { nodes?: readonly { name: string; bytes: string }[] } };
          } | null;
        }>(
          graphqlUrl,
          'query($id: SuiAddress!) { object(address: $id) { asMovePackage { modules(first: 50) { nodes { name bytes } } } } }',
          { id: pkgId },
        );
        const liveMod = live.object?.asMovePackage?.modules?.nodes?.find((m) => m.name === 'deposit');
        if (liveMod === undefined || liveMod.bytes !== recorded.modulesBase64['deposit']) {
          throw new Error(`${file.network}/${c.name} chainRead package ${pkgId} drifted`);
        }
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

async function main(): Promise<void> {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  const depositDir = path.join(repoRoot, 'vectors', 'deposit');

  const publicRpcs = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'registry', 'data', 'public-rpcs.json'), 'utf8'),
  ) as { readonly networks: Readonly<Record<string, readonly string[]>> };
  const envRpcs =
    process.env['DEPOSIT_VECTORS_RPC_URLS'] !== undefined &&
    process.env['DEPOSIT_VECTORS_RPC_URLS'].length > 0
      ? (JSON.parse(process.env['DEPOSIT_VECTORS_RPC_URLS']) as Record<string, string>)
      : {};

  let verifiedFiles = 0;
  for (const entry of fs.readdirSync(depositDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'reference') continue;
    const sub = path.join(depositDir, entry.name);
    for (const f of fs.readdirSync(sub).filter((n) => n.endsWith('.json')).sort()) {
      const file = JSON.parse(fs.readFileSync(path.join(sub, f), 'utf8')) as DepositVectorFile;
      const rpcUrl = envRpcs[file.network] ?? publicRpcs.networks[file.network]?.[0];
      if (rpcUrl === undefined) {
        throw new Error(`No RPC URL available for ${file.network}`);
      }
      if (file.scheme === 'eip155/1') {
        await verifyEip155File(file, rpcUrl);
      } else if (file.scheme === 'solana/1') {
        await verifySolanaFile(file, rpcUrl);
      } else if (file.scheme === 'sui/1') {
        await verifySuiFile(file, rpcUrl);
      }
      console.log(`  [PROOF OK] ${entry.name}/${f} (${String(file.cases.length)} cases)`);
      verifiedFiles += 1;
    }
  }
  console.log(`deposit:verify-proofs OK (${String(verifiedFiles)} file(s) verified live on-chain)`);
}

void main();
