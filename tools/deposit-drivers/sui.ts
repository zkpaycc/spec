import fs from 'node:fs';
import path from 'node:path';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import {
  bytesToHex,
  decodeBase58,
  deriveSuiDeposit,
  deterministicVectorNonceHex,
  encodeMinimalUintHex,
  hexToBytes,
  mintReferenceId,
  strip0x,
} from '../../vectors/deposit/reference/derive.ts';
import type { ReferenceTerm } from '../../vectors/format/reference/encode.ts';
import { decodeRegistryTreasury, isImmutablePublish } from './sui-anchor.ts';
import { readTransactionCommands } from './sui-publish.ts';
import type {
  DepositVectorCase,
  DepositVectorFamilyDriver,
  DepositVectorFile,
  DriverContext,
} from './types.ts';

const FREEZE_LIST = '0x00000000000000000000000000000000000000000000000000000000000000cf';
const ACC_ROOT = '0x0000000000000000000000000000000000000000000000000000000000000acc';
const SUI_TYPE = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
const LEADING_ZERO_DEST = '000000000000000000000000000000000000000000000000000000000000dead';
const QUOTE_EXPIRY_2030 = 1_893_456_000n;

function normalizeSuiAddr(addr: string): string {
  const clean = strip0x(addr).toLowerCase();
  return `0x${clean.padStart(64, '0')}`;
}

async function execSuiTx(
  grpc: SuiGrpcClient,
  signer: Ed25519Keypair,
  tx: Transaction,
  label: string,
): Promise<{ readonly digest: string; readonly eventTypes: readonly string[] }> {
  const res = await grpc.signAndExecuteTransaction({
    signer,
    transaction: tx,
    include: { effects: true, events: true },
  });
  const rec = res.$kind === 'Transaction' ? res.Transaction : res.FailedTransaction;
  if (!rec.effects.status.success) {
    throw new Error(`Sui tx ${label} (${rec.digest}) failed: ${JSON.stringify(rec.effects.status)}`);
  }
  await grpc.waitForTransaction({ digest: rec.digest });
  const eventTypes = rec.events.map((e) => e.eventType);
  return { digest: rec.digest, eventTypes };
}

async function waitForSettledBalance(
  grpc: SuiGrpcClient,
  owner: string,
  coinType: string,
  minAmount: bigint,
): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    const r = await grpc.getBalance({ owner, coinType });
    if (BigInt(r.balance.addressBalance) >= minAmount) return;
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new Error(`Timed out waiting for Sui settled balance >= ${minAmount.toString(10)} on ${owner}`);
}

async function readRegistry(
  grpc: SuiGrpcClient,
  registryId: string,
  packageId: string,
  treasury: string,
): Promise<Record<string, unknown>> {
  const { object } = await grpc.getObject({ objectId: registryId, include: { content: true } });
  const { type, content } = object;
  const ownerType = object.owner.$kind;
  if (type !== `${packageId}::deposit::Registry` || ownerType !== 'Shared') {
    throw new Error(`${registryId} is a ${ownerType} ${type}, not the shared Registry of ${packageId}`);
  }
  const registryTreasury = decodeRegistryTreasury(content);
  if (registryTreasury !== normalizeSuiAddr(treasury)) {
    throw new Error(`Registry ${registryId} pays the treasury ${registryTreasury}, not ${treasury}`);
  }
  return {
    objectId: registryId,
    type,
    ownerType,
    contentsBase64: Buffer.from(content).toString('base64'),
  };
}

function publicGraphqlUrl(repoRoot: string, network: string): string {
  const { networks } = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'registry', 'data', 'public-rpcs.json'), 'utf8'),
  ) as { readonly networks: Readonly<Record<string, readonly string[]>> };
  const url = networks[network]?.find((rpc) => rpc.includes('graphql'));
  if (url === undefined) {
    throw new Error(`No Sui GraphQL URL found in registry/data/public-rpcs.json for ${network}`);
  }
  return url;
}

async function readImmutablePackage(
  grpc: SuiGrpcClient,
  graphqlUrl: string,
  packageId: string,
): Promise<Record<string, unknown>> {
  const { response } = await grpc.ledgerService.getObject({
    objectId: packageId,
    readMask: { paths: ['object_id', 'previous_transaction', 'package.modules'] },
  });
  const publishDigest = response.object?.previousTransaction;
  if (publishDigest === undefined) {
    throw new Error(`Package ${packageId} names no publish transaction`);
  }
  if (!isImmutablePublish(await readTransactionCommands(graphqlUrl, publishDigest))) {
    throw new Error(`Package ${packageId} is not proven immutable by its publish ${publishDigest}`);
  }

  const modulesBase64: Record<string, string> = {};
  for (const mod of response.object?.package?.modules ?? []) {
    if (mod.name !== undefined && mod.contents !== undefined) {
      modulesBase64[mod.name] = Buffer.from(mod.contents).toString('base64');
    }
  }
  return { packageId, immutable: true, modulesBase64 };
}

export const suiDriver: DepositVectorFamilyDriver = {
  scheme: 'sui/1',

  async generateNetworkFile(ctx: DriverContext): Promise<DepositVectorFile> {
    const rawKey = process.env['DEPOSIT_VECTORS_SUI_KEY'];
    if (rawKey === undefined || rawKey.length === 0) {
      throw new Error('Missing DEPOSIT_VECTORS_SUI_KEY in environment');
    }
    const signer = Ed25519Keypair.fromSecretKey(rawKey.trim());
    const payerAddr = normalizeSuiAddr(signer.toSuiAddress());
    const payerHex = strip0x(payerAddr);

    const scheme = JSON.parse(
      fs.readFileSync(path.join(ctx.repoRoot, 'schemes', 'sui-1.json'), 'utf8'),
    ) as {
      readonly treasury: string;
      readonly deployments: readonly {
        readonly caip2: string;
        readonly anchor: string;
        readonly package_id: string;
      }[];
    };
    const dep = scheme.deployments.find((d) => d.caip2 === ctx.network);
    if (dep === undefined) {
      throw new Error(`No sui/1 deployment found in schemes/sui-1.json for ${ctx.network}`);
    }

    const registryId = normalizeSuiAddr(dep.anchor);
    const registryHex = strip0x(registryId);
    const registry32 = hexToBytes(registryHex);
    const packageId = normalizeSuiAddr(dep.package_id);

    const networkName = ctx.network === 'sui:mainnet' ? 'mainnet' : 'testnet';
    const grpc = new SuiGrpcClient({ network: networkName, baseUrl: ctx.rpcUrl });

    const chainIdRes = await grpc.getChainIdentifier();
    const chainIdentifier = chainIdRes.chainIdentifier;
    const networkRefHex = bytesToHex(decodeBase58(chainIdentifier).slice(0, 4));

    const validChainRead: Record<string, unknown> = {
      chainIdentifier,
      getObject: {
        [registryId]: await readRegistry(grpc, registryId, packageId, scheme.treasury),
      },
      getPackage: {
        [packageId]: await readImmutablePackage(
          grpc,
          publicGraphqlUrl(ctx.repoRoot, ctx.network),
          packageId,
        ),
      },
    };

    const customCoinType = process.env['DEPOSIT_VECTORS_SUI_COIN_TYPE'];

    interface SuiCasePlan {
      readonly name: string;
      readonly destinationHex: string;
      readonly terms: readonly ReferenceTerm[];
      readonly form: 'coin' | 'balance';
      readonly coinType: string;
      readonly amount: bigint;
    }

    const plans: SuiCasePlan[] = [
      {
        name: 'native-coin-no-terms',
        destinationHex: payerHex,
        terms: [],
        form: 'coin',
        coinType: SUI_TYPE,
        amount: 10_001n,
      },
      {
        name: 'native-balance-amount',
        destinationHex: payerHex,
        terms: [{ tag: 0x02, value: encodeMinimalUintHex(10_001n) }],
        form: 'balance',
        coinType: SUI_TYPE,
        amount: 10_001n,
      },
      {
        name: 'leading-zero-destination',
        destinationHex: LEADING_ZERO_DEST,
        terms: [],
        form: 'coin',
        coinType: SUI_TYPE,
        amount: 10_001n,
      },
    ];

    if (customCoinType !== undefined && customCoinType.length > 0) {
      plans.splice(2, 0, {
        name: 'every-term',
        destinationHex: payerHex,
        terms: [
          { tag: 0x01, value: bytesToHex(new TextEncoder().encode(customCoinType)) },
          { tag: 0x02, value: encodeMinimalUintHex(10_001n) },
          { tag: 0x03, value: encodeMinimalUintHex(QUOTE_EXPIRY_2030) },
        ],
        form: 'coin',
        coinType: customCoinType,
        amount: 10_001n,
      });
    } else {
      plans.splice(2, 0, {
        name: 'every-term-native-expiry',
        destinationHex: payerHex,
        terms: [
          { tag: 0x02, value: encodeMinimalUintHex(10_001n) },
          { tag: 0x03, value: encodeMinimalUintHex(QUOTE_EXPIRY_2030) },
        ],
        form: 'coin',
        coinType: SUI_TYPE,
        amount: 10_001n,
      });
    }

    const cases: DepositVectorCase[] = [];

    for (const plan of plans) {
      const nonce = deterministicVectorNonceHex(ctx.scheme, ctx.network, plan.name);
      const minted = mintReferenceId({
        family: 5,
        scheme: 1,
        networkRef: networkRefHex,
        anchor: registryHex,
        destination: plan.destinationHex,
        nonce,
        terms: plan.terms,
      });
      const dest32 = hexToBytes(plan.destinationHex);
      const destAddr = `0x${plan.destinationHex}`;
      const dig32 = hexToBytes(strip0x(minted.digestHex));
      const refDerived = deriveSuiDeposit(registry32, dest32, dig32);

      const simTx = new Transaction();
      simTx.setSender(payerAddr);
      simTx.moveCall({
        target: `${packageId}::deposit::deposit_address`,
        arguments: [
          simTx.object(registryId),
          simTx.pure.address(destAddr),
          simTx.pure.vector('u8', Array.from(dig32)),
        ],
      });
      const simRes = await grpc.simulateTransaction({
        transaction: simTx,
        include: { commandResults: true },
      });
      const retBcs = simRes.commandResults[0]?.returnValues[0]?.bcs;
      if (retBcs === undefined || retBcs.length !== 32) {
        throw new Error(`Unexpected Sui deposit_address simulation on ${plan.name}`);
      }
      const onchainDeposit = `0x${bytesToHex(new Uint8Array(retBcs))}`;
      if (onchainDeposit !== refDerived.address) {
        throw new Error(
          `Three-way mismatch on sui/1 ${plan.name}: onchain=${onchainDeposit} ref=${refDerived.address}`,
        );
      }

      const fundTx = new Transaction();
      const payment = { type: plan.coinType, balance: plan.amount };
      if (plan.form === 'coin') {
        fundTx.transferObjects([fundTx.coin(payment)], refDerived.address);
      } else {
        fundTx.moveCall({
          target: '0x2::balance::send_funds',
          typeArguments: [plan.coinType],
          arguments: [fundTx.balance(payment), fundTx.pure.address(refDerived.address)],
        });
      }
      const payRes = await execSuiTx(grpc, signer, fundTx, `pay-${plan.name}`);

      let sweepRes: { readonly digest: string; readonly eventTypes: readonly string[] };
      if (plan.form === 'coin') {
        const depCoins = await grpc.listCoins({
          owner: refDerived.address,
          coinType: plan.coinType,
        });
        const targetCoin = depCoins.objects[0];
        if (targetCoin === undefined) {
          throw new Error(`No deposit coin found at ${refDerived.address}`);
        }
        const sweepTx = new Transaction();
        const recv = sweepTx.receivingRef({
          objectId: targetCoin.objectId,
          version: targetCoin.version,
          digest: targetCoin.digest,
        });
        const vec = sweepTx.makeMoveVec({
          type: `0x2::transfer::Receiving<0x2::coin::Coin<${plan.coinType}>>`,
          elements: [recv],
        });
        sweepTx.moveCall({
          target: `${packageId}::deposit::sweep_coins`,
          typeArguments: [plan.coinType],
          arguments: [
            sweepTx.object(registryId),
            sweepTx.object(FREEZE_LIST),
            sweepTx.pure.address(destAddr),
            sweepTx.pure.vector('u8', Array.from(dig32)),
            vec,
          ],
        });
        sweepRes = await execSuiTx(grpc, signer, sweepTx, `sweep-coins-${plan.name}`);
      } else {
        await waitForSettledBalance(grpc, refDerived.address, plan.coinType, plan.amount);
        const sweepTx = new Transaction();
        sweepTx.moveCall({
          target: `${packageId}::deposit::sweep_balance`,
          typeArguments: [plan.coinType],
          arguments: [
            sweepTx.object(registryId),
            sweepTx.object(FREEZE_LIST),
            sweepTx.object(ACC_ROOT),
            sweepTx.pure.address(destAddr),
            sweepTx.pure.vector('u8', Array.from(dig32)),
          ],
        });
        sweepRes = await execSuiTx(grpc, signer, sweepTx, `sweep-balance-${plan.name}`);
      }

      if (!sweepRes.eventTypes.some((t) => t.endsWith('::deposit::Swept'))) {
        throw new Error(`Missing Swept event in Sui sweep ${sweepRes.digest}`);
      }

      cases.push({
        name: plan.name,
        id: minted.id,
        network: ctx.network,
        digest: minted.digestHex,
        destination: destAddr,
        anchorCheck: { status: 'verified' },
        chainRead: validChainRead,
        deposit: refDerived.address,
        extras: { registryId },
        provedBy: [
          { kind: 'payment', tx: payRes.digest },
          { kind: 'sweep', tx: sweepRes.digest },
        ],
      });
      console.log(
        `  [sui/1] ${plan.name} deposit=${refDerived.address} pay=${payRes.digest} sweep=${sweepRes.digest}`,
      );
    }

    const negName = 'wrong-anchor-refused';
    const missingReg32 = registry32.slice();
    missingReg32[31] = (missingReg32[31] ?? 0) ^ 0x01;
    const missingRegId = `0x${bytesToHex(missingReg32)}`;
    const negMinted = mintReferenceId({
      family: 5,
      scheme: 1,
      networkRef: networkRefHex,
      anchor: bytesToHex(missingReg32),
      destination: payerHex,
      nonce: deterministicVectorNonceHex(ctx.scheme, ctx.network, negName),
      terms: [],
    });
    cases.push({
      name: negName,
      id: negMinted.id,
      network: ctx.network,
      digest: negMinted.digestHex,
      destination: payerAddr,
      anchorCheck: { status: 'unsupported', reason: 'not-deployed' },
      chainRead: {
        chainIdentifier,
        getObject: {
          [missingRegId]: null,
        },
        getPackage: {},
      },
      deposit: null,
    });

    return {
      fileVersion: 1,
      scheme: 'sui/1',
      network: ctx.network,
      anchor: registryId,
      generatedFrom: ctx.generatedFrom,
      cases,
    };
  },
};
