import fs from 'node:fs';
import path from 'node:path';
import { GrpcTypes, SuiGrpcClient } from '@mysten/sui/grpc';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { normalizeSuiAddress } from '@mysten/sui/utils';
import {
  bytesToHex,
  decodeBase58,
  deriveSuiDeposit,
  deriveSuiRegistryId,
  deterministicVectorNonceHex,
  encodeMinimalUintHex,
  hexToBytes,
  mintReferenceId,
  parseSuiRegistryBcs,
  strip0x,
} from '../derive.ts';
import type { ReferenceTerm } from '../../format-vectors/encode.ts';
import {
  derivePublishedIds,
  fetchPublishTransaction,
  readPublishedCode,
  type SuiDeployment,
} from './sui-publish.ts';
import type {
  AnchorCheckExpected,
  DepositVectorCase,
  DepositVectorFamilyDriver,
  DepositVectorFile,
  DriverContext,
} from './types.ts';

const ACC_ROOT = '0x0000000000000000000000000000000000000000000000000000000000000acc';
const SUI_TYPE = '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI';
const LEADING_ZERO_DEST = '000000000000000000000000000000000000000000000000000000000000dead';
const QUOTE_EXPIRY_2030 = 1_893_456_000n;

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
  rootId: string,
  expectedIndex: bigint,
): Promise<Record<string, unknown>> {
  const { response } = await grpc.ledgerService.batchGetObjects({
    requests: [{ objectId: registryId }],
    readMask: { paths: ['object_id', 'owner', 'object_type', 'contents'] },
  });
  const entry = response.objects[0]?.result;
  if (entry?.oneofKind !== 'object') {
    throw new Error(`${registryId} could not be read from gRPC`);
  }
  const obj = entry.object;
  const type = obj.objectType;
  const isShared = obj.owner?.kind === GrpcTypes.Owner_OwnerKind.SHARED;
  const rawBcs = obj.contents?.value;
  if (type !== `${packageId}::deposit::Registry` || !isShared || rawBcs === undefined) {
    throw new Error(`${registryId} is not the shared Registry of ${packageId}`);
  }
  const parsed = parseSuiRegistryBcs(rawBcs);
  if (
    parsed === null ||
    parsed.id !== registryId ||
    parsed.root !== rootId ||
    parsed.index !== expectedIndex
  ) {
    throw new Error(`${registryId} BCS contents did not match root ${rootId} index ${expectedIndex.toString()}`);
  }
  return {
    objectId: registryId,
    type,
    ownerType: 'Shared',
    bcs: Buffer.from(rawBcs).toString('base64'),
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

async function readPublish(graphqlUrl: string, deployment: SuiDeployment): Promise<Uint8Array> {
  const transaction = await fetchPublishTransaction(graphqlUrl, deployment.packageId);
  readPublishedCode(transaction, deployment);
  return transaction;
}

/** What a lying node can name: a package with the same code, whose `Registry` is another one. */
async function publishElsewhere(
  publish: Uint8Array,
): Promise<{ readonly packageId: string; readonly transaction: Uint8Array }> {
  const copy = Transaction.from(publish);
  copy.setSender(`0x${LEADING_ZERO_DEST}`);
  const transaction = await copy.build();
  return { packageId: derivePublishedIds(transaction).packageId, transaction };
}

export const suiDriver: DepositVectorFamilyDriver = {
  scheme: 'sui/1',

  async generateNetworkFile(ctx: DriverContext): Promise<DepositVectorFile> {
    const rawKey = process.env['DEPOSIT_VECTORS_SUI_KEY'];
    if (rawKey === undefined || rawKey.length === 0) {
      throw new Error('Missing DEPOSIT_VECTORS_SUI_KEY in environment');
    }
    const signer = Ed25519Keypair.fromSecretKey(rawKey.trim());
    const payerAddr = signer.toSuiAddress();
    const payerHex = strip0x(payerAddr);

    const scheme = JSON.parse(
      fs.readFileSync(path.join(ctx.repoRoot, 'schemes', 'sui-1.json'), 'utf8'),
    ) as {
      readonly deployments: readonly {
        readonly caip2: string;
        readonly anchor: string;
        readonly package_id: string;
        readonly root_id: string;
      }[];
    };
    const dep = scheme.deployments.find((d) => d.caip2 === ctx.network);
    if (dep === undefined) {
      throw new Error(`No sui/1 deployment found in schemes/sui-1.json for ${ctx.network}`);
    }

    const registry0Id = normalizeSuiAddress(dep.anchor);
    const registry0Hex = strip0x(registry0Id);
    const registry032 = hexToBytes(registry0Hex);
    const packageId = normalizeSuiAddress(dep.package_id);
    const rootId = normalizeSuiAddress(dep.root_id);
    const root32 = hexToBytes(strip0x(rootId));
    const registry1 = deriveSuiRegistryId(root32, 1n);
    const registry1Id = registry1.address;
    const registry1Hex = strip0x(registry1Id);

    const networkName = ctx.network === 'sui:mainnet' ? 'mainnet' : 'testnet';
    const grpc = new SuiGrpcClient({ network: networkName, baseUrl: ctx.rpcUrl });

    const chainIdRes = await grpc.getChainIdentifier();
    const chainIdentifier = chainIdRes.chainIdentifier;
    const networkRefHex = bytesToHex(decodeBase58(chainIdentifier).slice(0, 4));

    const registry0 = await readRegistry(grpc, registry0Id, packageId, rootId, 0n);
    const registry1Obj = await readRegistry(grpc, registry1Id, packageId, rootId, 1n);
    const publish = await readPublish(publicGraphqlUrl(ctx.repoRoot, ctx.network), {
      packageId,
      rootId,
    });
    const validChainRead: Record<string, unknown> = {
      chainIdentifier,
      getObject: {
        [registry0Id]: registry0,
        [registry1Id]: registry1Obj,
      },
      getPublishTransaction: { [packageId]: Buffer.from(publish).toString('base64') },
    };

    const customCoinType = process.env['DEPOSIT_VECTORS_SUI_COIN_TYPE'];

    interface SuiCasePlan {
      readonly name: string;
      readonly registryId: string;
      readonly registryHex: string;
      readonly registry32: Uint8Array;
      readonly destinationHex: string;
      readonly terms: readonly ReferenceTerm[];
      readonly form: 'coin' | 'balance';
      readonly coinType: string;
      readonly amount: bigint;
    }

    const plans: SuiCasePlan[] = [
      {
        name: 'native-coin-no-terms',
        registryId: registry0Id,
        registryHex: registry0Hex,
        registry32: registry032,
        destinationHex: payerHex,
        terms: [],
        form: 'coin',
        coinType: SUI_TYPE,
        amount: 10_001n,
      },
      {
        name: 'native-balance-amount',
        registryId: registry0Id,
        registryHex: registry0Hex,
        registry32: registry032,
        destinationHex: payerHex,
        terms: [{ tag: 0x02, value: encodeMinimalUintHex(10_001n) }],
        form: 'balance',
        coinType: SUI_TYPE,
        amount: 10_001n,
      },
      {
        name: 'registry-1-coin',
        registryId: registry1Id,
        registryHex: registry1Hex,
        registry32: registry1.raw,
        destinationHex: payerHex,
        terms: [],
        form: 'coin',
        coinType: SUI_TYPE,
        amount: 10_001n,
      },
      {
        name: 'registry-1-balance',
        registryId: registry1Id,
        registryHex: registry1Hex,
        registry32: registry1.raw,
        destinationHex: payerHex,
        terms: [{ tag: 0x02, value: encodeMinimalUintHex(10_001n) }],
        form: 'balance',
        coinType: SUI_TYPE,
        amount: 10_001n,
      },
      {
        name: 'leading-zero-destination',
        registryId: registry0Id,
        registryHex: registry0Hex,
        registry32: registry032,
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
        registryId: registry0Id,
        registryHex: registry0Hex,
        registry32: registry032,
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
        registryId: registry0Id,
        registryHex: registry0Hex,
        registry32: registry032,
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
        anchor: plan.registryHex,
        destination: plan.destinationHex,
        nonce,
        terms: plan.terms,
      });
      const dest32 = hexToBytes(plan.destinationHex);
      const destAddr = `0x${plan.destinationHex}`;
      const dig32 = hexToBytes(strip0x(minted.digestHex));
      const refDerived = deriveSuiDeposit(plan.registry32, dest32, dig32);

      const simTx = new Transaction();
      simTx.setSender(payerAddr);
      simTx.moveCall({
        target: `${packageId}::deposit::deposit_address`,
        arguments: [
          simTx.object(plan.registryId),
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
            sweepTx.object(plan.registryId),
            vec,
            sweepTx.pure.address(destAddr),
            sweepTx.pure.vector('u8', Array.from(dig32)),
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
            sweepTx.object(plan.registryId),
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
        extras: { registryId: plan.registryId },
        provedBy: [
          { kind: 'payment', tx: payRes.digest },
          { kind: 'sweep', tx: sweepRes.digest },
        ],
      });
      console.log(
        `  [sui/1] ${plan.name} deposit=${refDerived.address} pay=${payRes.digest} sweep=${sweepRes.digest}`,
      );
    }

    const refuse = (
      name: string,
      anchorHex: string,
      reason: NonNullable<AnchorCheckExpected['reason']>,
      chainRead: Readonly<Record<string, unknown>>,
    ): DepositVectorCase => {
      const { id, digestHex } = mintReferenceId({
        family: 5,
        scheme: 1,
        networkRef: networkRefHex,
        anchor: anchorHex,
        destination: payerHex,
        nonce: deterministicVectorNonceHex(ctx.scheme, ctx.network, name),
        terms: [],
      });
      return {
        name,
        id,
        network: ctx.network,
        digest: digestHex,
        destination: payerAddr,
        anchorCheck: { status: 'unsupported', reason },
        chainRead: { chainIdentifier, ...chainRead },
        deposit: null,
      };
    };

    const missingReg32 = registry032.slice();
    missingReg32[31] = (missingReg32[31] ?? 0) ^ 0x01;
    const missingRegHex = bytesToHex(missingReg32);
    cases.push(
      refuse('wrong-anchor-refused', missingRegHex, 'not-deployed', {
        getObject: { [`0x${missingRegHex}`]: null },
        getPublishTransaction: {},
      }),
    );

    const foreign = await publishElsewhere(publish);
    cases.push(
      refuse('foreign-package-refused', registry0Hex, 'anchor-mismatch', {
        getObject: {
          [registry0Id]: { ...registry0, type: `${foreign.packageId}::deposit::Registry` },
        },
        getPublishTransaction: {
          [foreign.packageId]: Buffer.from(foreign.transaction).toString('base64'),
        },
      }),
    );

    const forgedBcs = Buffer.from(String(registry0['bcs']), 'base64');
    forgedBcs[64] = (forgedBcs[64] ?? 0) ^ 0x01;
    cases.push(
      refuse('forged-root-bcs-refused', registry0Hex, 'anchor-mismatch', {
        getObject: {
          [registry0Id]: { ...registry0, bcs: forgedBcs.toString('base64') },
        },
        getPublishTransaction: { [packageId]: Buffer.from(publish).toString('base64') },
      }),
    );

    return {
      fileVersion: 1,
      scheme: 'sui/1',
      network: ctx.network,
      anchor: registry0Id,
      generatedFrom: ctx.generatedFrom,
      cases,
    };
  },
};
