import fs from 'node:fs';
import path from 'node:path';
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  SOLANA_ATA_PROGRAM_ID,
  SOLANA_TOKEN_2022_PROGRAM_ID,
  SOLANA_TOKEN_PROGRAM_ID,
  bytesToHex,
  concatBytes,
  decodeBase58,
  deriveSolanaAta,
  deriveSolanaDeposit,
  deriveSolanaPda,
  deterministicVectorNonceHex,
  encodeBase58,
  encodeMinimalUintHex,
  hexToBytes,
  mintReferenceId,
  strip0x,
} from '../derive.ts';
import type { ReferenceTerm } from '../../format-vectors/encode.ts';
import type {
  DepositVectorCase,
  DepositVectorFamilyDriver,
  DepositVectorFile,
  DriverContext,
} from './types.ts';

const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const BPF_LOADER_UPGRADEABLE = 'BPFLoaderUpgradeab1e11111111111111111111111';
const SWEPT_LOG_PREFIX = 'Program data: emtwYXkuc3dlcHQ=';
const QUOTE_EXPIRY_2030 = 1_893_456_000n;

interface SolAccountMeta {
  readonly pubkey: Uint8Array;
  readonly isSigner: boolean;
  readonly isWritable: boolean;
}

interface SolInstruction {
  readonly programId: Uint8Array;
  readonly keys: readonly SolAccountMeta[];
  readonly data: Uint8Array;
}

interface SolRpcAccountValue {
  readonly lamports: number;
  readonly owner: string;
  readonly executable: boolean;
  readonly data: readonly [string, string];
}

interface SolRpcResponse<T> {
  readonly result?: T;
  readonly error?: { readonly code?: number; readonly message?: string };
}

function encodeShortVec(len: number): Uint8Array {
  const out: number[] = [];
  let rem = len;
  for (;;) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      out.push(elem);
      break;
    }
    elem |= 0x80;
    out.push(elem);
  }
  return Uint8Array.from(out);
}

function u32Le(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v, true);
  return b;
}

function u64Le(v: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
}

function buildSignedLegacyTx(
  signers: readonly { readonly secretKey32: Uint8Array; readonly pubkey32: Uint8Array }[],
  recentBlockhash: string,
  instructions: readonly SolInstruction[],
): string {
  const feePayer = signers[0];
  if (feePayer === undefined) throw new Error('At least one signer required');

  const metaMap = new Map<
    string,
    { pubkey: Uint8Array; isSigner: boolean; isWritable: boolean }
  >();
  const touch = (pubkey: Uint8Array, isSigner: boolean, isWritable: boolean): void => {
    const k = encodeBase58(pubkey);
    const prev = metaMap.get(k);
    if (prev === undefined) {
      metaMap.set(k, { pubkey, isSigner, isWritable });
    } else {
      prev.isSigner = prev.isSigner || isSigner;
      prev.isWritable = prev.isWritable || isWritable;
    }
  };

  touch(feePayer.pubkey32, true, true);
  for (const s of signers.slice(1)) touch(s.pubkey32, true, false);
  for (const ix of instructions) {
    touch(ix.programId, false, false);
    for (const k of ix.keys) touch(k.pubkey, k.isSigner, k.isWritable);
  }

  const feePayerKey = encodeBase58(feePayer.pubkey32);
  const all = [...metaMap.values()];
  const writableSigners = all.filter((a) => a.isSigner && a.isWritable);
  writableSigners.sort((a, b) =>
    encodeBase58(a.pubkey) === feePayerKey
      ? -1
      : encodeBase58(b.pubkey) === feePayerKey
        ? 1
        : 0,
  );
  const readonlySigners = all.filter((a) => a.isSigner && !a.isWritable);
  const writableNonSigners = all.filter((a) => !a.isSigner && a.isWritable);
  const readonlyNonSigners = all.filter((a) => !a.isSigner && !a.isWritable);
  const ordered = [
    ...writableSigners,
    ...readonlySigners,
    ...writableNonSigners,
    ...readonlyNonSigners,
  ];

  const indexOf = new Map<string, number>();
  ordered.forEach((a, i) => indexOf.set(encodeBase58(a.pubkey), i));

  const header = new Uint8Array([
    writableSigners.length + readonlySigners.length,
    readonlySigners.length,
    readonlyNonSigners.length,
  ]);

  const compiledIxs = instructions.map((ix) => {
    const progIdx = indexOf.get(encodeBase58(ix.programId));
    if (progIdx === undefined) throw new Error('Missing program index');
    const keyIdxs = Uint8Array.from(
      ix.keys.map((k) => {
        const idx = indexOf.get(encodeBase58(k.pubkey));
        if (idx === undefined) throw new Error('Missing key index');
        return idx;
      }),
    );
    return concatBytes(
      new Uint8Array([progIdx]),
      encodeShortVec(keyIdxs.length),
      keyIdxs,
      encodeShortVec(ix.data.length),
      ix.data,
    );
  });

  const message = concatBytes(
    header,
    encodeShortVec(ordered.length),
    ...ordered.map((a) => a.pubkey),
    decodeBase58(recentBlockhash),
    encodeShortVec(compiledIxs.length),
    ...compiledIxs,
  );

  const signerByPub = new Map(signers.map((s) => [encodeBase58(s.pubkey32), s.secretKey32]));
  const numSigs = header[0] ?? 0;
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < numSigs; i += 1) {
    const pub = ordered[i]?.pubkey;
    if (pub === undefined) throw new Error('Missing signer slot');
    const sec = signerByPub.get(encodeBase58(pub));
    if (sec === undefined) throw new Error(`Missing secret key for ${encodeBase58(pub)}`);
    signatures.push(ed25519.sign(message, sec));
  }

  return Buffer.from(concatBytes(encodeShortVec(signatures.length), ...signatures, message)).toString(
    'base64',
  );
}

async function solRpc<T>(rpcUrl: string, method: string, params: readonly unknown[] = []): Promise<T> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (res.status === 429 || res.status >= 500) {
      if (attempt < 5) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      throw new Error(`HTTP ${String(res.status)} on Solana ${method}`);
    }
    if (!res.ok) throw new Error(`HTTP ${String(res.status)} on Solana ${method}`);
    const body = (await res.json()) as SolRpcResponse<T>;
    if (body.error !== undefined) {
      throw new Error(`Solana ${method} error: ${body.error.message ?? JSON.stringify(body.error)}`);
    }
    if (body.result === undefined) throw new Error(`Solana ${method} returned undefined`);
    return body.result;
  }
  throw new Error(`Exhausted retries on Solana ${method}`);
}

async function sendAndConfirmSol(
  rpcUrl: string,
  signers: readonly { readonly secretKey32: Uint8Array; readonly pubkey32: Uint8Array }[],
  instructions: readonly SolInstruction[],
): Promise<{ readonly signature: string; readonly logs: readonly string[] }> {
  const bh = await solRpc<{ readonly value: { readonly blockhash: string } }>(
    rpcUrl,
    'getLatestBlockhash',
    [{ commitment: 'confirmed' }],
  );
  const b64 = buildSignedLegacyTx(signers, bh.value.blockhash, instructions);
  const signature = await solRpc<string>(rpcUrl, 'sendTransaction', [
    b64,
    { encoding: 'base64', preflightCommitment: 'confirmed' },
  ]);

  for (let i = 0; i < 45; i += 1) {
    const tx = await solRpc<{
      readonly meta?: { readonly err: unknown; readonly logMessages?: readonly string[] } | null;
    } | null>(rpcUrl, 'getTransaction', [
      signature,
      { commitment: 'confirmed', maxSupportedTransactionVersion: 0 },
    ]);
    if (tx !== null && tx.meta !== undefined && tx.meta !== null) {
      if (tx.meta.err !== null) {
        throw new Error(`Solana tx ${signature} failed: ${JSON.stringify(tx.meta.err)}`);
      }
      return { signature, logs: tx.meta.logMessages ?? [] };
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Timed out confirming Solana tx ${signature}`);
}

function ixSystemTransfer(from32: Uint8Array, to32: Uint8Array, lamports: bigint): SolInstruction {
  return {
    programId: decodeBase58(SYSTEM_PROGRAM),
    keys: [
      { pubkey: from32, isSigner: true, isWritable: true },
      { pubkey: to32, isSigner: false, isWritable: true },
    ],
    data: concatBytes(u32Le(2), u64Le(lamports)),
  };
}

function ixSystemCreateAccount(
  payer32: Uint8Array,
  newAccount32: Uint8Array,
  lamports: bigint,
  space: bigint,
  owner32: Uint8Array,
): SolInstruction {
  return {
    programId: decodeBase58(SYSTEM_PROGRAM),
    keys: [
      { pubkey: payer32, isSigner: true, isWritable: true },
      { pubkey: newAccount32, isSigner: true, isWritable: true },
    ],
    data: concatBytes(u32Le(0), u64Le(lamports), u64Le(space), owner32),
  };
}

function ixInitializeMint2(
  tokenProgram32: Uint8Array,
  mint32: Uint8Array,
  decimals: number,
  mintAuthority32: Uint8Array,
): SolInstruction {
  return {
    programId: tokenProgram32,
    keys: [{ pubkey: mint32, isSigner: false, isWritable: true }],
    data: concatBytes(new Uint8Array([20, decimals]), mintAuthority32, new Uint8Array([0])),
  };
}

function ixCreateAtaIdempotent(
  payer32: Uint8Array,
  ata32: Uint8Array,
  owner32: Uint8Array,
  mint32: Uint8Array,
  tokenProgram32: Uint8Array,
): SolInstruction {
  return {
    programId: decodeBase58(SOLANA_ATA_PROGRAM_ID),
    keys: [
      { pubkey: payer32, isSigner: true, isWritable: true },
      { pubkey: ata32, isSigner: false, isWritable: true },
      { pubkey: owner32, isSigner: false, isWritable: false },
      { pubkey: mint32, isSigner: false, isWritable: false },
      { pubkey: decodeBase58(SYSTEM_PROGRAM), isSigner: false, isWritable: false },
      { pubkey: tokenProgram32, isSigner: false, isWritable: false },
    ],
    data: new Uint8Array([1]),
  };
}

function ixMintTo(
  tokenProgram32: Uint8Array,
  mint32: Uint8Array,
  destAta32: Uint8Array,
  authority32: Uint8Array,
  amount: bigint,
): SolInstruction {
  return {
    programId: tokenProgram32,
    keys: [
      { pubkey: mint32, isSigner: false, isWritable: true },
      { pubkey: destAta32, isSigner: false, isWritable: true },
      { pubkey: authority32, isSigner: true, isWritable: false },
    ],
    data: concatBytes(new Uint8Array([7]), u64Le(amount)),
  };
}

function ixTransferChecked(
  tokenProgram32: Uint8Array,
  srcAta32: Uint8Array,
  mint32: Uint8Array,
  dstAta32: Uint8Array,
  owner32: Uint8Array,
  amount: bigint,
  decimals: number,
): SolInstruction {
  return {
    programId: tokenProgram32,
    keys: [
      { pubkey: srcAta32, isSigner: false, isWritable: true },
      { pubkey: mint32, isSigner: false, isWritable: false },
      { pubkey: dstAta32, isSigner: false, isWritable: true },
      { pubkey: owner32, isSigner: true, isWritable: false },
    ],
    data: concatBytes(new Uint8Array([12]), u64Le(amount), new Uint8Array([decimals])),
  };
}

function parseSolanaSecret(raw: string): { secretKey32: Uint8Array; pubkey32: Uint8Array } {
  const trimmed = raw.trim();
  let bytes: Uint8Array;
  if (trimmed.startsWith('[')) {
    bytes = Uint8Array.from(JSON.parse(trimmed) as number[]);
  } else if (fs.existsSync(trimmed)) {
    bytes = Uint8Array.from(JSON.parse(fs.readFileSync(trimmed, 'utf8')) as number[]);
  } else {
    bytes = decodeBase58(trimmed);
  }
  const secretKey32 = bytes.slice(0, 32);
  const pubkey32 = bytes.length >= 64 ? bytes.slice(32, 64) : ed25519.getPublicKey(secretKey32);
  return { secretKey32, pubkey32 };
}

function serializeAccountForChainRead(val: SolRpcAccountValue | null): Record<string, unknown> | null {
  if (val === null) return null;
  return {
    lamports: String(val.lamports),
    owner: val.owner,
    executable: val.executable,
    dataBase64: val.data[0],
  };
}

export const solanaDriver: DepositVectorFamilyDriver = {
  scheme: 'solana/1',

  async generateNetworkFile(ctx: DriverContext): Promise<DepositVectorFile> {
    const rawKey = process.env['DEPOSIT_VECTORS_SOLANA_KEY'];
    if (rawKey === undefined || rawKey.length === 0) {
      throw new Error('Missing DEPOSIT_VECTORS_SOLANA_KEY in environment');
    }
    const payer = parseSolanaSecret(rawKey);
    const payerHex = bytesToHex(payer.pubkey32);

    const scheme = JSON.parse(
      fs.readFileSync(path.join(ctx.repoRoot, 'schemes', 'solana-1.json'), 'utf8'),
    ) as {
      readonly treasury: string;
      readonly deployments: readonly { readonly caip2: string; readonly anchor: string }[];
    };
    const dep = scheme.deployments.find((d) => d.caip2 === ctx.network);
    if (dep === undefined) {
      throw new Error(`No solana/1 deployment found in schemes/solana-1.json for ${ctx.network}`);
    }

    const programId = dep.anchor;
    const programId32 = decodeBase58(programId);
    const programIdHex = bytesToHex(programId32);
    const treasury32 = decodeBase58(scheme.treasury);

    const genesisHash = await solRpc<string>(ctx.rpcUrl, 'getGenesisHash', []);
    const networkRefHex = bytesToHex(decodeBase58(genesisHash));

    const progInfo = await solRpc<{ readonly value: SolRpcAccountValue | null }>(
      ctx.rpcUrl,
      'getAccountInfo',
      [programId, { encoding: 'base64', commitment: 'confirmed' }],
    );
    if (progInfo.value === null) {
      throw new Error(`Solana program ${programId} not found on ${ctx.network}`);
    }
    const progDataPda = deriveSolanaPda([programId32], decodeBase58(BPF_LOADER_UPGRADEABLE)).address;
    const progDataInfo = await solRpc<{ readonly value: SolRpcAccountValue | null }>(
      ctx.rpcUrl,
      'getAccountInfo',
      [progDataPda, { encoding: 'base64', commitment: 'confirmed' }],
    );
    if (progDataInfo.value === null) {
      throw new Error(`Solana ProgramData ${progDataPda} not found on ${ctx.network}`);
    }

    const validChainRead: Record<string, unknown> = {
      getGenesisHash: genesisHash,
      getAccountInfo: {
        [programId]: serializeAccountForChainRead(progInfo.value),
        [progDataPda]: serializeAccountForChainRead(progDataInfo.value),
      },
    };

    const mintRent = BigInt(
      await solRpc<number>(ctx.rpcUrl, 'getMinimumBalanceForRentExemption', [82]),
    );

    const createTestMint = async (tokenProgramId: string): Promise<Uint8Array> => {
      const tokenProgram32 = decodeBase58(tokenProgramId);
      const mintSec = ed25519.utils.randomSecretKey();
      const mintPub = ed25519.getPublicKey(mintSec);
      const payerAta = deriveSolanaAta(payer.pubkey32, tokenProgram32, mintPub).raw;
      await sendAndConfirmSol(
        ctx.rpcUrl,
        [payer, { secretKey32: mintSec, pubkey32: mintPub }],
        [
          ixSystemCreateAccount(payer.pubkey32, mintPub, mintRent, 82n, tokenProgram32),
          ixInitializeMint2(tokenProgram32, mintPub, 0, payer.pubkey32),
          ixCreateAtaIdempotent(payer.pubkey32, payerAta, payer.pubkey32, mintPub, tokenProgram32),
          ixMintTo(tokenProgram32, mintPub, payerAta, payer.pubkey32, 100_000n),
        ],
      );
      return mintPub;
    };

    const classicMint32 = await createTestMint(SOLANA_TOKEN_PROGRAM_ID);
    const token2022Mint32 = await createTestMint(SOLANA_TOKEN_2022_PROGRAM_ID);

    interface SolCasePlan {
      readonly name: string;
      readonly kind: 'native' | 'spl-token' | 'spl-token-2022';
      readonly mint32?: Uint8Array;
      readonly tokenProgramId?: string;
      readonly terms: readonly ReferenceTerm[];
      readonly amount: bigint;
    }

    const plans: SolCasePlan[] = [
      {
        name: 'native-no-terms',
        kind: 'native',
        terms: [],
        amount: 2_000_000n,
      },
      {
        name: 'spl-token-amount',
        kind: 'spl-token',
        mint32: classicMint32,
        tokenProgramId: SOLANA_TOKEN_PROGRAM_ID,
        terms: [
          { tag: 0x01, value: `00${bytesToHex(classicMint32)}` },
          { tag: 0x02, value: encodeMinimalUintHex(10_001n) },
        ],
        amount: 10_001n,
      },
      {
        name: 'token-2022-amount',
        kind: 'spl-token-2022',
        mint32: token2022Mint32,
        tokenProgramId: SOLANA_TOKEN_2022_PROGRAM_ID,
        terms: [
          { tag: 0x01, value: `01${bytesToHex(token2022Mint32)}` },
          { tag: 0x02, value: encodeMinimalUintHex(10_001n) },
        ],
        amount: 10_001n,
      },
      {
        name: 'every-term',
        kind: 'spl-token',
        mint32: classicMint32,
        tokenProgramId: SOLANA_TOKEN_PROGRAM_ID,
        terms: [
          { tag: 0x01, value: `00${bytesToHex(classicMint32)}` },
          { tag: 0x02, value: encodeMinimalUintHex(10_001n) },
          { tag: 0x03, value: encodeMinimalUintHex(QUOTE_EXPIRY_2030) },
        ],
        amount: 10_001n,
      },
    ];

    const cases: DepositVectorCase[] = [];

    for (const plan of plans) {
      const nonce = deterministicVectorNonceHex(ctx.scheme, ctx.network, plan.name);
      const minted = mintReferenceId({
        family: 3,
        scheme: 1,
        networkRef: networkRefHex,
        anchor: programIdHex,
        destination: payerHex,
        nonce,
        terms: plan.terms,
      });
      const dig32 = hexToBytes(strip0x(minted.digestHex));
      const depositPda = deriveSolanaDeposit(programId32, payer.pubkey32, dig32);

      if (plan.kind === 'native') {
        const payRes = await sendAndConfirmSol(ctx.rpcUrl, [payer], [
          ixSystemTransfer(payer.pubkey32, depositPda.raw, plan.amount),
        ]);
        const sweepIx: SolInstruction = {
          programId: programId32,
          keys: [
            { pubkey: depositPda.raw, isSigner: false, isWritable: true },
            { pubkey: payer.pubkey32, isSigner: false, isWritable: true },
            { pubkey: treasury32, isSigner: false, isWritable: true },
            { pubkey: decodeBase58(SYSTEM_PROGRAM), isSigner: false, isWritable: false },
          ],
          data: concatBytes(new Uint8Array([0x00]), dig32),
        };
        const sweepRes = await sendAndConfirmSol(ctx.rpcUrl, [payer], [sweepIx]);
        if (!sweepRes.logs.some((l) => l.startsWith(SWEPT_LOG_PREFIX))) {
          throw new Error(`Missing zkpay.swept log in Solana sweep ${sweepRes.signature}`);
        }
        cases.push({
          name: plan.name,
          id: minted.id,
          network: ctx.network,
          digest: minted.digestHex,
          destination: `0x${payerHex}`,
          anchorCheck: { status: 'verified' },
          chainRead: validChainRead,
          deposit: depositPda.address,
          extras: {},
          provedBy: [
            { kind: 'payment', tx: payRes.signature },
            { kind: 'sweep', tx: sweepRes.signature },
          ],
        });
        console.log(
          `  [solana/1] ${plan.name} deposit=${depositPda.address} pay=${payRes.signature} sweep=${sweepRes.signature}`,
        );
      } else {
        const mint32 = plan.mint32;
        const tokenProgId = plan.tokenProgramId;
        if (mint32 === undefined || tokenProgId === undefined) throw new Error('Missing mint');
        const tokenProgram32 = decodeBase58(tokenProgId);
        const payerAta = deriveSolanaAta(payer.pubkey32, tokenProgram32, mint32).raw;
        const depositAta = deriveSolanaAta(depositPda.raw, tokenProgram32, mint32);
        const treasuryAta = deriveSolanaAta(treasury32, tokenProgram32, mint32).raw;

        const payRes = await sendAndConfirmSol(ctx.rpcUrl, [payer], [
          ixCreateAtaIdempotent(payer.pubkey32, depositAta.raw, depositPda.raw, mint32, tokenProgram32),
          ixTransferChecked(tokenProgram32, payerAta, mint32, depositAta.raw, payer.pubkey32, plan.amount, 0),
        ]);

        const sweepIx: SolInstruction = {
          programId: programId32,
          keys: [
            { pubkey: payer.pubkey32, isSigner: true, isWritable: true },
            { pubkey: depositPda.raw, isSigner: false, isWritable: false },
            { pubkey: depositAta.raw, isSigner: false, isWritable: true },
            { pubkey: mint32, isSigner: false, isWritable: false },
            { pubkey: payer.pubkey32, isSigner: false, isWritable: false },
            { pubkey: payerAta, isSigner: false, isWritable: true },
            { pubkey: treasuryAta, isSigner: false, isWritable: true },
            { pubkey: tokenProgram32, isSigner: false, isWritable: false },
            { pubkey: decodeBase58(SOLANA_ATA_PROGRAM_ID), isSigner: false, isWritable: false },
            { pubkey: decodeBase58(SYSTEM_PROGRAM), isSigner: false, isWritable: false },
          ],
          data: concatBytes(new Uint8Array([0x01]), dig32),
        };
        const sweepRes = await sendAndConfirmSol(ctx.rpcUrl, [payer], [
          ixCreateAtaIdempotent(payer.pubkey32, treasuryAta, treasury32, mint32, tokenProgram32),
          sweepIx,
        ]);
        if (!sweepRes.logs.some((l) => l.startsWith(SWEPT_LOG_PREFIX))) {
          throw new Error(`Missing zkpay.swept log in Solana token sweep ${sweepRes.signature}`);
        }

        cases.push({
          name: plan.name,
          id: minted.id,
          network: ctx.network,
          digest: minted.digestHex,
          destination: `0x${payerHex}`,
          anchorCheck: { status: 'verified' },
          chainRead: validChainRead,
          deposit: depositPda.address,
          extras: {
            ata: depositAta.address,
            mint: encodeBase58(mint32),
            tokenProgram: tokenProgId,
          },
          provedBy: [
            { kind: 'payment', tx: payRes.signature },
            { kind: 'sweep', tx: sweepRes.signature },
          ],
        });
        console.log(
          `  [solana/1] ${plan.name} deposit=${depositPda.address} ata=${depositAta.address} sweep=${sweepRes.signature}`,
        );
      }
    }

    const negName = 'wrong-anchor-refused';
    const fakeProgram32 = programId32.slice();
    fakeProgram32[31] = (fakeProgram32[31] ?? 0) ^ 0x01;
    const fakeProgramId = encodeBase58(fakeProgram32);
    const fakeProgInfo = await solRpc<{ readonly value: SolRpcAccountValue | null }>(
      ctx.rpcUrl,
      'getAccountInfo',
      [fakeProgramId, { encoding: 'base64', commitment: 'confirmed' }],
    );
    const negMinted = mintReferenceId({
      family: 3,
      scheme: 1,
      networkRef: networkRefHex,
      anchor: bytesToHex(fakeProgram32),
      destination: payerHex,
      nonce: deterministicVectorNonceHex(ctx.scheme, ctx.network, negName),
      terms: [],
    });
    cases.push({
      name: negName,
      id: negMinted.id,
      network: ctx.network,
      digest: negMinted.digestHex,
      destination: `0x${payerHex}`,
      anchorCheck: { status: 'unsupported', reason: 'not-deployed' },
      chainRead: {
        getGenesisHash: genesisHash,
        getAccountInfo: {
          [fakeProgramId]: serializeAccountForChainRead(fakeProgInfo.value),
        },
      },
      deposit: null,
    });

    return {
      fileVersion: 1,
      scheme: 'solana/1',
      network: ctx.network,
      anchor: `0x${programIdHex}`,
      generatedFrom: ctx.generatedFrom,
      cases,
    };
  },
};
