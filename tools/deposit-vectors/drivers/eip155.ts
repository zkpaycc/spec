import fs from 'node:fs';
import path from 'node:path';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import {
  bytesToHex,
  concatBytes,
  deriveEip155Deposit,
  deterministicVectorNonceHex,
  encodeMinimalUintHex,
  hexToBytes,
  mintReferenceId,
  strip0x,
  toEip55,
} from '../derive.ts';
import type { ReferenceTerm } from '../../format-vectors/encode.ts';
import type {
  DepositVectorCase,
  DepositVectorFamilyDriver,
  DepositVectorFile,
  DriverContext,
} from './types.ts';

const SWEPT_TOPIC0 = `0x${bytesToHex(
  keccak_256(new TextEncoder().encode('Swept(address,address,address,bytes32,uint256,uint256,bool)')),
)}`;

const CANONICAL_WRAPPED_ERC20: Readonly<Record<string, string>> = {
  'eip155:11155111': '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14',
  'eip155:84532': '0x4200000000000000000000000000000000000006',
  'eip155:97': '0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd',
};

const PRIMARY_NETWORK = 'eip155:11155111';
const LEADING_ZERO_DEST = '000000000000000000000000000000000000dead';
const QUOTE_EXPIRY_2030 = 1_893_456_000n;

interface JsonRpcResponse<T> {
  readonly result?: T;
  readonly error?: { readonly code?: number; readonly message?: string };
}

interface EvmReceipt {
  readonly status: string;
  readonly transactionHash: string;
  readonly logs: readonly {
    readonly address: string;
    readonly topics: readonly string[];
    readonly data: string;
  }[];
}

type RlpInput = Uint8Array | readonly RlpInput[];

function encodeRlpLength(len: number, offset: number): Uint8Array {
  if (len < 56) return new Uint8Array([offset + len]);
  const hex = len.toString(16);
  const lenBytes = hexToBytes(hex.length % 2 === 0 ? hex : `0${hex}`);
  return concatBytes(new Uint8Array([offset + 55 + lenBytes.length]), lenBytes);
}

function rlpEncode(item: RlpInput): Uint8Array {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && (item[0] ?? 0) < 0x80) return item;
    return concatBytes(encodeRlpLength(item.length, 0x80), item);
  }
  const encodedItems = item.map((el) => rlpEncode(el));
  const payload = concatBytes(...encodedItems);
  return concatBytes(encodeRlpLength(payload.length, 0xc0), payload);
}

function bigintToMinimalBytes(value: bigint): Uint8Array {
  if (value === 0n) return new Uint8Array(0);
  const hex = value.toString(16);
  return hexToBytes(hex.length % 2 === 0 ? hex : `0${hex}`);
}

function abiWordBytes(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(32);
  out.set(bytes, 32 - bytes.length);
  return out;
}

function abiWordBigInt(value: bigint): Uint8Array {
  return abiWordBytes(bigintToMinimalBytes(value));
}

function stripLeadingZeros(bytes: Uint8Array): Uint8Array {
  let i = 0;
  while (i < bytes.length && bytes[i] === 0) i += 1;
  return bytes.slice(i);
}

async function evmRpc<T>(rpcUrl: string, method: string, params: readonly unknown[]): Promise<T> {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`HTTP ${String(res.status)} on ${method}`);
  const body = (await res.json()) as JsonRpcResponse<T>;
  if (body.error !== undefined) {
    throw new Error(`RPC ${method} error: ${body.error.message ?? JSON.stringify(body.error)}`);
  }
  if (body.result === undefined) throw new Error(`RPC ${method} returned undefined`);
  return body.result;
}

function privateKeyToAddress(privKey32: Uint8Array): Uint8Array {
  const uncompressed = secp256k1.getPublicKey(privKey32, false);
  return keccak_256(uncompressed.slice(1)).slice(12);
}

function signEip1559Tx(
  privKey32: Uint8Array,
  tx: {
    readonly chainId: bigint;
    readonly nonce: bigint;
    readonly maxPriorityFeePerGas: bigint;
    readonly maxFeePerGas: bigint;
    readonly gasLimit: bigint;
    readonly to: Uint8Array;
    readonly value: bigint;
    readonly data: Uint8Array;
  },
): string {
  const fields: RlpInput[] = [
    bigintToMinimalBytes(tx.chainId),
    bigintToMinimalBytes(tx.nonce),
    bigintToMinimalBytes(tx.maxPriorityFeePerGas),
    bigintToMinimalBytes(tx.maxFeePerGas),
    bigintToMinimalBytes(tx.gasLimit),
    tx.to,
    bigintToMinimalBytes(tx.value),
    tx.data,
    [],
  ];
  const unsigned = concatBytes(new Uint8Array([0x02]), rlpEncode(fields));
  const msgHash = keccak_256(unsigned);
  const sig = secp256k1.sign(msgHash, privKey32, { prehash: false, format: 'recovered' });
  const yParity = sig[0] ?? 0;
  const r = stripLeadingZeros(sig.slice(1, 33));
  const s = stripLeadingZeros(sig.slice(33, 65));
  const signed = concatBytes(
    new Uint8Array([0x02]),
    rlpEncode([...fields, bigintToMinimalBytes(BigInt(yParity)), r, s]),
  );
  return `0x${bytesToHex(signed)}`;
}

async function waitForReceipt(rpcUrl: string, txHash: string): Promise<EvmReceipt> {
  for (let i = 0; i < 60; i += 1) {
    const receipt = await evmRpc<EvmReceipt | null>(rpcUrl, 'eth_getTransactionReceipt', [txHash]);
    if (receipt !== null) return receipt;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`Timed out waiting for EVM receipt ${txHash}`);
}

async function sendEvmTx(
  rpcUrl: string,
  privKey32: Uint8Array,
  chainId: bigint,
  nonceRef: { value: bigint },
  to20: Uint8Array,
  value: bigint,
  data: Uint8Array,
  gasLimit: bigint,
): Promise<EvmReceipt> {
  const gasPriceHex = await evmRpc<string>(rpcUrl, 'eth_gasPrice', []);
  const gasPrice = BigInt(gasPriceHex);
  const maxPriorityFeePerGas = gasPrice / 10n > 1_000_000_000n ? gasPrice / 10n : 1_000_000_000n;
  const maxFeePerGas = gasPrice * 2n + maxPriorityFeePerGas;

  const raw = signEip1559Tx(privKey32, {
    chainId,
    nonce: nonceRef.value,
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit,
    to: to20,
    value,
    data,
  });
  nonceRef.value += 1n;
  const txHash = await evmRpc<string>(rpcUrl, 'eth_sendRawTransaction', [raw]);
  const receipt = await waitForReceipt(rpcUrl, txHash);
  if (receipt.status !== '0x1') {
    throw new Error(`EVM tx ${txHash} reverted (status=${receipt.status})`);
  }
  return receipt;
}

function encodeDepositAddressCall(dest20: Uint8Array, digest32: Uint8Array): string {
  return `0x${bytesToHex(concatBytes(hexToBytes('130f5a4b'), abiWordBytes(dest20), digest32))}`;
}

function encodeSweepCall(dest20: Uint8Array, digest32: Uint8Array, assets: readonly Uint8Array[]): string {
  const head = concatBytes(
    hexToBytes('302d999d'),
    abiWordBytes(dest20),
    digest32,
    abiWordBigInt(96n),
    abiWordBigInt(BigInt(assets.length)),
    ...assets.map((a) => abiWordBytes(a)),
  );
  return `0x${bytesToHex(head)}`;
}

function encodeErc20BalanceOf(owner20: Uint8Array): string {
  return `0x${bytesToHex(concatBytes(hexToBytes('70a08231'), abiWordBytes(owner20)))}`;
}

function encodeErc20Transfer(to20: Uint8Array, amount: bigint): Uint8Array {
  return concatBytes(hexToBytes('a9059cbb'), abiWordBytes(to20), abiWordBigInt(amount));
}

function loadFactoryAnchor(repoRoot: string, network: string): string {
  const schemePath = path.join(repoRoot, 'schemes', 'eip155-1.json');
  const scheme = JSON.parse(fs.readFileSync(schemePath, 'utf8')) as {
    readonly anchor: { readonly value: string };
    readonly deployments: readonly { readonly caip2: string; readonly anchor: string }[];
  };
  const dep = scheme.deployments.find((d) => d.caip2 === network);
  return (dep?.anchor ?? scheme.anchor.value).toLowerCase();
}

export const eip155Driver: DepositVectorFamilyDriver = {
  scheme: 'eip155/1',

  async generateNetworkFile(ctx: DriverContext): Promise<DepositVectorFile> {
    const rawKey = process.env['DEPOSIT_VECTORS_EVM_KEY'];
    if (rawKey === undefined || rawKey.length === 0) {
      throw new Error('Missing DEPOSIT_VECTORS_EVM_KEY in environment');
    }
    const privKey32 = hexToBytes(strip0x(rawKey));
    const payer20 = privateKeyToAddress(privKey32);
    const payerHex = bytesToHex(payer20);

    const chainIdNum = BigInt(ctx.network.split(':')[1] ?? '0');
    const liveChainIdHex = await evmRpc<string>(ctx.rpcUrl, 'eth_chainId', []);
    if (BigInt(liveChainIdHex) !== chainIdNum) {
      throw new Error(
        `RPC chainId mismatch for ${ctx.network}: got ${BigInt(liveChainIdHex).toString(10)}`,
      );
    }

    const factoryHex = strip0x(loadFactoryAnchor(ctx.repoRoot, ctx.network));
    const factory20 = hexToBytes(factoryHex);
    const implRet = await evmRpc<string>(ctx.rpcUrl, 'eth_call', [
      { to: `0x${factoryHex}`, data: '0x3a4741bd' },
      'latest',
    ]);
    const impl20 = hexToBytes(strip0x(implRet).slice(24, 64));

    const wrappedAddr = CANONICAL_WRAPPED_ERC20[ctx.network];
    if (wrappedAddr === undefined) {
      throw new Error(`No canonical wrapped ERC-20 configured for ${ctx.network}`);
    }
    const token20 = hexToBytes(strip0x(wrappedAddr));
    const tokenHex = bytesToHex(token20);

    const startNonceHex = await evmRpc<string>(ctx.rpcUrl, 'eth_getTransactionCount', [
      `0x${payerHex}`,
      'pending',
    ]);
    const nonceRef = { value: BigInt(startNonceHex) };

    const wrappedBalHex = await evmRpc<string>(ctx.rpcUrl, 'eth_call', [
      { to: wrappedAddr, data: encodeErc20BalanceOf(payer20) },
      'latest',
    ]);
    if (BigInt(wrappedBalHex) < 50_000n) {
      await sendEvmTx(
        ctx.rpcUrl,
        privKey32,
        chainIdNum,
        nonceRef,
        token20,
        100_000n,
        hexToBytes('d0e30db0'),
        350_000n,
      );
    }

    const networkRefHex = encodeMinimalUintHex(chainIdNum);
    const isPrimary = ctx.network === PRIMARY_NETWORK;

    interface CasePlan {
      readonly name: string;
      readonly destinationHex: string;
      readonly terms: readonly ReferenceTerm[];
      readonly assetKind: 'native' | 'erc20';
      readonly amount: bigint;
    }

    const plans: CasePlan[] = [
      {
        name: 'native-no-terms',
        destinationHex: payerHex,
        terms: [],
        assetKind: 'native',
        amount: 10_001n,
      },
      {
        name: 'erc20-amount',
        destinationHex: payerHex,
        terms: [
          { tag: 0x01, value: tokenHex },
          { tag: 0x02, value: encodeMinimalUintHex(10_001n) },
        ],
        assetKind: 'erc20',
        amount: 10_001n,
      },
    ];

    if (isPrimary) {
      plans.push(
        {
          name: 'every-term',
          destinationHex: payerHex,
          terms: [
            { tag: 0x01, value: tokenHex },
            { tag: 0x02, value: encodeMinimalUintHex(10_001n) },
            { tag: 0x03, value: encodeMinimalUintHex(QUOTE_EXPIRY_2030) },
          ],
          assetKind: 'erc20',
          amount: 10_001n,
        },
        {
          name: 'leading-zero-destination',
          destinationHex: LEADING_ZERO_DEST,
          terms: [],
          assetKind: 'native',
          amount: 10_001n,
        },
      );
    }

    const cases: DepositVectorCase[] = [];

    for (const plan of plans) {
      const nonce = deterministicVectorNonceHex(ctx.scheme, ctx.network, plan.name);
      const minted = mintReferenceId({
        family: 1,
        scheme: 1,
        networkRef: networkRefHex,
        anchor: factoryHex,
        destination: plan.destinationHex,
        nonce,
        terms: plan.terms,
      });
      const dest20 = hexToBytes(plan.destinationHex);
      const dig32 = hexToBytes(strip0x(minted.digestHex));

      const refDerived = deriveEip155Deposit(factory20, impl20, dest20, dig32);
      const viewRet = await evmRpc<string>(ctx.rpcUrl, 'eth_call', [
        { to: `0x${factoryHex}`, data: encodeDepositAddressCall(dest20, dig32) },
        'latest',
      ]);
      const viewDeposit = toEip55(hexToBytes(strip0x(viewRet).slice(24, 64)));
      if (viewDeposit !== refDerived.address) {
        throw new Error(
          `Three-way mismatch on ${ctx.network}/${plan.name}: view=${viewDeposit} ref=${refDerived.address}`,
        );
      }

      const payReceipt =
        plan.assetKind === 'native'
          ? await sendEvmTx(
              ctx.rpcUrl,
              privKey32,
              chainIdNum,
              nonceRef,
              refDerived.raw,
              plan.amount,
              new Uint8Array(0),
              350_000n,
            )
          : await sendEvmTx(
              ctx.rpcUrl,
              privKey32,
              chainIdNum,
              nonceRef,
              token20,
              0n,
              encodeErc20Transfer(refDerived.raw, plan.amount),
              350_000n,
            );

      const sweepAsset = plan.assetKind === 'native' ? new Uint8Array(20) : token20;
      const sweepData = hexToBytes(strip0x(encodeSweepCall(dest20, dig32, [sweepAsset])));
      const sweepReceipt = await sendEvmTx(
        ctx.rpcUrl,
        privKey32,
        chainIdNum,
        nonceRef,
        factory20,
        0n,
        sweepData,
        1_200_000n,
      );

      const depositTopic = `0x000000000000000000000000${strip0x(refDerived.address).toLowerCase()}`;
      const sweptLog = sweepReceipt.logs.find(
        (l) =>
          l.address.toLowerCase() === `0x${factoryHex}` &&
          l.topics[0]?.toLowerCase() === SWEPT_TOPIC0.toLowerCase() &&
          l.topics[1]?.toLowerCase() === depositTopic,
      );
      if (sweptLog === undefined) {
        throw new Error(
          `Sweep tx ${sweepReceipt.transactionHash} missing Swept log from ${refDerived.address}`,
        );
      }

      cases.push({
        name: plan.name,
        id: minted.id,
        network: ctx.network,
        digest: minted.digestHex,
        destination: `0x${plan.destinationHex}`,
        anchorCheck: { status: 'verified' },
        deposit: refDerived.address,
        extras: {},
        provedBy: [
          { kind: 'payment', tx: payReceipt.transactionHash },
          { kind: 'sweep', tx: sweepReceipt.transactionHash },
        ],
      });
      console.log(
        `  [eip155/1 ${ctx.network}] ${plan.name} deposit=${refDerived.address} pay=${payReceipt.transactionHash} sweep=${sweepReceipt.transactionHash}`,
      );
    }

    const flippedAnchor = factory20.slice();
    flippedAnchor[19] = (flippedAnchor[19] ?? 0) ^ 0x01;
    const negName = 'wrong-anchor-refused';
    const negMinted = mintReferenceId({
      family: 1,
      scheme: 1,
      networkRef: networkRefHex,
      anchor: bytesToHex(flippedAnchor),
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
      anchorCheck: { status: 'unsupported', reason: 'anchor-mismatch' },
      deposit: null,
    });

    return {
      fileVersion: 1,
      scheme: 'eip155/1',
      network: ctx.network,
      anchor: `0x${factoryHex}`,
      generatedFrom: ctx.generatedFrom,
      cases,
    };
  },
};
