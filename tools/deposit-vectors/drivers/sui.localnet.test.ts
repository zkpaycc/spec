import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { SuiGrpcClient } from '@mysten/sui/grpc';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction, type TransactionObjectArgument } from '@mysten/sui/transactions';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPublishedCode } from './sui-publish.ts';
import { suiDriver } from './sui.ts';
import type { DepositVectorFile } from './types.ts';

const SUI_BIN = process.env['SUI_BIN'];
const CONTRACTS_DIR = process.env['CONTRACTS_DIR'];
const NETWORK = 'sui:testnet';
const RPC_PORT = 19_700 + (process.pid % 200);
const RPC_URL = `http://127.0.0.1:${String(RPC_PORT)}`;
const SUI_TYPE = '0x2::sui::SUI';
const TEST_COIN_MANIFEST = `[package]
name = "test_coin"
edition = "2024"

[addresses]
test_coin = "0x0"
`;
const TEST_COIN_SOURCE = `module test_coin::test_coin;

public struct TEST_COIN has drop {}

#[allow(deprecated_usage)]
fun init(witness: TEST_COIN, ctx: &mut TxContext) {
    let (mut cap, metadata) =
        sui::coin::create_currency(witness, 6, b"TEST", b"", b"", option::none(), ctx);
    cap.mint(1_000_000, ctx).into_balance().send_funds(ctx.sender());
    transfer::public_freeze_object(metadata);
    transfer::public_freeze_object(cap);
}
`;

interface CompiledPackage {
  modules: string[];
  dependencies: string[];
}

interface Anchor {
  readonly packageId: string;
  readonly rootId: string;
  readonly registryId: string;
}

describe.skipIf(SUI_BIN === undefined || CONTRACTS_DIR === undefined)(
  'sui/1 deposit driver on a local network',
  () => {
    let tmpDir = '';
    let network: ChildProcess | undefined;
    const history = http.createServer((req, res) => void servePublish(req, res));
    let historyIsEmpty = false;
    let grpc: SuiGrpcClient;
    let deployer: Ed25519Keypair;
    let anchor: Anchor;
    let testCoin: CompiledPackage;

    beforeAll(async () => {
      if (SUI_BIN === undefined) return;
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zkpay-sui-driver-'));
      const genesis = spawnSync(SUI_BIN, ['genesis', '-f', '--working-dir', tmpDir], {
        encoding: 'utf8',
      });
      if (genesis.status !== 0) throw new Error(`sui genesis failed: ${genesis.stderr}`);
      deployer = readGenesisKey(path.join(tmpDir, 'sui.keystore'));
      network = spawn(
        SUI_BIN,
        ['start', '--network.config', tmpDir, '--fullnode-rpc-port', String(RPC_PORT)],
        { stdio: 'ignore' },
      );
      grpc = new SuiGrpcClient({ network: 'localnet', baseUrl: RPC_URL });
      await vi.waitFor(() => grpc.getChainIdentifier(), { timeout: 60_000, interval: 500 });
      await new Promise<void>((resolve) => history.listen(0, '127.0.0.1', resolve));
      anchor = await deploy(makeImmutable);
      testCoin = buildTestCoin();
    }, 120_000);

    afterAll(async () => {
      history.close();
      if (network !== undefined) {
        const exited = new Promise((resolve) => network?.once('exit', resolve));
        network.kill('SIGTERM');
        await exited;
      }
      if (tmpDir.length > 0) fs.rmSync(tmpDir, { recursive: true, force: true });
    }, 60_000);

    /** Answers like the Sui GraphQL service, which needs a Postgres that a local network lacks. */
    async function servePublish(
      req: http.IncomingMessage,
      res: http.ServerResponse,
    ): Promise<void> {
      if (historyIsEmpty) {
        res.end(JSON.stringify({ data: { object: { previousTransaction: null } } }));
        return;
      }
      const { variables } = JSON.parse(await text(req)) as { variables: { id: string } };
      const { ledgerService } = grpc;
      const { response: published } = await ledgerService.getObject({
        objectId: variables.id,
        readMask: { paths: ['previous_transaction'] },
      });
      const { response } = await ledgerService.getTransaction({
        digest: published.object?.previousTransaction ?? '',
        readMask: { paths: ['transaction.bcs'] },
      });
      const bytes = response.transaction?.transaction?.bcs?.value ?? new Uint8Array();
      const transactionBcs = Buffer.from(bytes).toString('base64');
      res.end(JSON.stringify({ data: { object: { previousTransaction: { transactionBcs } } } }));
    }

    function readGenesisKey(keystore: string): Ed25519Keypair {
      const keys = JSON.parse(fs.readFileSync(keystore, 'utf8')) as string[];
      const ed25519 = keys.map((k) => Buffer.from(k, 'base64')).find((raw) => raw[0] === 0);
      if (ed25519 === undefined) throw new Error('The genesis keystore has no Ed25519 key');
      return Ed25519Keypair.fromSecretKey(ed25519.subarray(1));
    }

    async function execute(
      tx: Transaction,
      signer = deployer,
    ): Promise<ReadonlyMap<string, string>> {
      const res = await grpc.signAndExecuteTransaction({
        signer,
        transaction: tx,
        include: { effects: true, objectTypes: true },
      });
      if (res.$kind !== 'Transaction') throw new Error(`Setup failed: ${JSON.stringify(res)}`);
      const { digest, effects, objectTypes } = res.Transaction;
      await grpc.waitForTransaction({ digest });
      return new Map(
        effects.changedObjects
          .filter((change) => change.idOperation === 'Created')
          .map(({ objectId }) => [objectTypes[objectId] ?? '', objectId]),
      );
    }

    function makeImmutable(tx: Transaction, cap: TransactionObjectArgument): void {
      tx.moveCall({ target: '0x2::package::make_immutable', arguments: [cap] });
    }

    async function deploy(
      handleCap: (tx: Transaction, cap: TransactionObjectArgument) => void,
    ): Promise<Anchor> {
      const artifact = JSON.parse(
        fs.readFileSync(path.join(CONTRACTS_DIR ?? '', 'artifacts', 'sui-1', 'modules.json'), 'utf8'),
      ) as CompiledPackage;
      const publish = new Transaction();
      handleCap(publish, publish.publish(artifact));
      const created = await execute(publish);
      const packageId = created.get('package');
      if (packageId === undefined) throw new Error('The publish created no package');
      const rootId = created.get(`${packageId}::deposit::Root`);
      if (rootId === undefined) throw new Error('The publish created no Root');
      const registryId = created.get(`${packageId}::deposit::Registry`);
      if (registryId === undefined) throw new Error('The publish created no Registry');
      const capId = created.get(`${packageId}::deposit::FeeCollectorCap`);
      if (capId === undefined) throw new Error('The publish created no FeeCollectorCap');
      const createReg1 = new Transaction();
      createReg1.moveCall({
        target: `${packageId}::deposit::create_registry`,
        arguments: [createReg1.object(rootId), createReg1.object(capId)],
      });
      await execute(createReg1);
      return { packageId, rootId, registryId };
    }

    function buildTestCoin(): CompiledPackage {
      const packageDir = path.join(tmpDir, 'test-coin');
      fs.mkdirSync(path.join(packageDir, 'sources'), { recursive: true });
      fs.writeFileSync(path.join(packageDir, 'Move.toml'), TEST_COIN_MANIFEST);
      fs.writeFileSync(path.join(packageDir, 'sources', 'test_coin.move'), TEST_COIN_SOURCE);
      const build = spawnSync(
        SUI_BIN ?? '',
        ['move', 'build', '-e', 'testnet', '--path', packageDir, '--dump-bytecode-as-base64'],
        { encoding: 'utf8', env: { ...process.env, SUI_CONFIG_DIR: tmpDir } },
      );
      if (build.status !== 0) throw new Error(`The test coin did not build: ${build.stderr}`);
      return JSON.parse(build.stdout) as CompiledPackage;
    }

    async function mintTestCoin(owner: Ed25519Keypair): Promise<string> {
      const publish = new Transaction();
      publish.transferObjects([publish.publish(testCoin)], owner.toSuiAddress());
      const packageId = (await execute(publish, owner)).get('package');
      if (packageId === undefined) throw new Error('The test coin was not published');
      return `${packageId}::test_coin::TEST_COIN`;
    }

    async function fundAddressBalance(owner: string, amount: bigint): Promise<void> {
      const tx = new Transaction();
      const [coin] = tx.splitCoins(tx.gas, [amount]);
      tx.moveCall({
        target: '0x2::coin::send_funds',
        typeArguments: [SUI_TYPE],
        arguments: [coin, tx.pure.address(owner)],
      });
      await execute(tx);
    }

    function generate({ packageId, rootId, registryId }: Anchor): Promise<DepositVectorFile> {
      const repoRoot = fs.mkdtempSync(path.join(tmpDir, 'spec-'));
      fs.mkdirSync(path.join(repoRoot, 'schemes'));
      fs.writeFileSync(
        path.join(repoRoot, 'schemes', 'sui-1.json'),
        JSON.stringify({
          deployments: [
            { caip2: NETWORK, anchor: registryId, package_id: packageId, root_id: rootId },
          ],
        }),
      );
      const { port } = history.address() as AddressInfo;
      const graphqlUrl = `http://127.0.0.1:${String(port)}/graphql`;
      fs.mkdirSync(path.join(repoRoot, 'registry', 'data'), { recursive: true });
      fs.writeFileSync(
        path.join(repoRoot, 'registry', 'data', 'public-rpcs.json'),
        JSON.stringify({ networks: { [NETWORK]: [graphqlUrl] } }),
      );
      return suiDriver.generateNetworkFile({
        scheme: 'sui/1',
        network: NETWORK,
        rpcUrl: RPC_URL,
        generatedFrom: `${'0'.repeat(40)}+local`,
        repoRoot,
        contractsDir: '',
      });
    }

    describe('with a payer that holds only an address balance', () => {
      beforeEach(() => {
        vi.stubEnv('DEPOSIT_VECTORS_SUI_KEY', Ed25519Keypair.generate().getSecretKey());
        vi.stubEnv('DEPOSIT_VECTORS_SUI_COIN_TYPE', SUI_TYPE);
      });

      afterEach(() => {
        historyIsEmpty = false;
        vi.unstubAllEnvs();
      });

      it('pays and sweeps every case and records the Registry and the publish', async () => {
        const key = Ed25519Keypair.generate();
        const payer = key.toSuiAddress();
        vi.stubEnv('DEPOSIT_VECTORS_SUI_KEY', key.getSecretKey());
        await fundAddressBalance(payer, 3_000_000_000n);
        const coinType = await mintTestCoin(key);
        vi.stubEnv('DEPOSIT_VECTORS_SUI_COIN_TYPE', coinType);

        for (const type of [SUI_TYPE, coinType]) {
          expect((await grpc.listCoins({ owner: payer, coinType: type })).objects).toEqual([]);
        }

        const file = await generate(anchor);

        expect(file.cases.map((c) => [c.name, c.anchorCheck.status])).toEqual([
          ['native-coin-no-terms', 'verified'],
          ['native-balance-amount', 'verified'],
          ['every-term', 'verified'],
          ['registry-1-coin', 'verified'],
          ['registry-1-balance', 'verified'],
          ['leading-zero-destination', 'verified'],
          ['wrong-anchor-refused', 'unsupported'],
          ['foreign-package-refused', 'unsupported'],
          ['forged-root-bcs-refused', 'unsupported'],
        ]);
        const merchant = file.cases.find((c) => c.name === 'leading-zero-destination')?.destination;
        const { balance } = await grpc.getBalance({ owner: merchant ?? '' });
        expect(balance.balance).toBe('9950');

        const [first] = file.cases;
        expect(first?.chainRead).toMatchObject({
          getObject: { [anchor.registryId]: { ownerType: 'Shared' } },
        });
        const publishes = first?.chainRead?.['getPublishTransaction'] as Record<string, string>;
        const publish = Buffer.from(publishes[anchor.packageId] ?? '', 'base64');
        expect(readPublishedCode(publish, anchor).modules).toHaveLength(1);
      }, 120_000);

      it('refuses invalid Registry and package states', async () => {
        await expect(generate({ ...anchor, packageId: '0x2' })).rejects.toThrow(
          /not the shared Registry/,
        );

        const upgradeable = await deploy((tx, cap) => {
          tx.transferObjects([cap], deployer.toSuiAddress());
        });
        await expect(generate(upgradeable)).rejects.toThrow(/not proven immutable/);

        historyIsEmpty = true;
        await expect(generate(anchor)).rejects.toThrow(/does not have the transaction/);
      }, 120_000);
    });
  },
);
