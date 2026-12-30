import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bytesToHex, decodeBase58, mintReferenceId } from './derive.ts';
import type { DepositVectorFile, ProofEntry } from './drivers/types.ts';
import { listEndpoints, verifyEip155File, verifySolanaFile, verifySuiFile } from './verify-proofs.ts';

const CHAIN_ID = '69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD';
const REGISTRY = `0x${'a1'.repeat(32)}`;
const PACKAGE = `0x${'b2'.repeat(32)}`;
const TREASURY = `0x${'c3'.repeat(32)}`;
const OTHER_TREASURY = `0x${'d4'.repeat(32)}`;
const MODULE = Buffer.from('deposit module').toString('base64');
const MAKE_IMMUTABLE = `0x${'2'.padStart(64, '0')}::package::make_immutable`;
const SUI_DEPOSIT = `0x${'0e'.repeat(32)}`;
const SUI_COIN = `0x${'2'.padStart(64, '0')}::sui::SUI`;
const USDC_COIN = `0x${'e5'.repeat(32)}::usdc::USDC`;

const publish = { __typename: 'PublishCommand' };
const makeImmutable = {
  __typename: 'MoveCallCommand',
  function: { fullyQualifiedName: MAKE_IMMUTABLE },
  arguments: [{ cmd: 0 }],
};
const transferCap = { __typename: 'TransferObjectsCommand' };

function registryBytes(...addresses: readonly string[]): string {
  return Buffer.from(addresses.map((a) => a.slice(2)).join(''), 'hex').toString('base64');
}

function mint(family: number, anchor: string, destination: string, asset?: string): string {
  return mintReferenceId({
    family,
    scheme: 1,
    networkRef: '01',
    anchor: anchor.slice(2),
    destination: destination.slice(2),
    nonce: '00'.repeat(16),
    terms: asset === undefined ? [] : [{ tag: 0x01, value: asset }],
  }).id;
}

function recordedFile(
  contentsBase64?: string,
  proof: { readonly immutable?: boolean } = contentsBase64 === undefined ? {} : { immutable: true },
  provedBy?: readonly ProofEntry[],
  coin?: string,
): DepositVectorFile {
  const destination = `0x${'0d'.repeat(32)}`;
  const asset = coin === undefined ? undefined : Buffer.from(coin).toString('hex');
  return {
    fileVersion: 1,
    scheme: 'sui/1',
    network: 'sui:testnet',
    anchor: REGISTRY,
    generatedFrom: `${'0'.repeat(40)}+test`,
    cases: [
      {
        name: 'native-coin-no-terms',
        id: mint(5, REGISTRY, destination, asset),
        network: 'sui:testnet',
        digest: `0x${'00'.repeat(32)}`,
        destination,
        anchorCheck: { status: 'verified' },
        chainRead: {
          chainIdentifier: CHAIN_ID,
          getObject: {
            [REGISTRY]: {
              type: `${PACKAGE}::deposit::Registry`,
              ownerType: 'Shared',
              ...(contentsBase64 === undefined ? {} : { contentsBase64 }),
            },
          },
          getPackage: { [PACKAGE]: { ...proof, modulesBase64: { deposit: MODULE } } },
        },
        deposit: SUI_DEPOSIT,
        ...(provedBy === undefined ? {} : { provedBy }),
      },
    ],
  };
}

describe('verifySuiFile', () => {
  let liveRegistry: string;
  let publishCommands: readonly object[] | undefined;
  let liveEffects: object;

  function livePublish(query: string): object | null {
    if (publishCommands === undefined) return null;
    const first = Number(/commands\(first: (\d+)\)/.exec(query)?.[1]);
    return {
      commands: {
        pageInfo: { hasNextPage: publishCommands.length > first },
        nodes: publishCommands.slice(0, first),
      },
    };
  }

  function liveObject(id: string, query: string): object {
    if (id === REGISTRY) {
      const contents = { type: { repr: `${PACKAGE}::deposit::Registry` }, bcs: liveRegistry };
      return { owner: { __typename: 'Shared' }, asMoveObject: { contents } };
    }
    return {
      asMovePackage: { modules: { nodes: [{ name: 'deposit', bytes: MODULE }] } },
      previousTransaction: { kind: livePublish(query) },
    };
  }

  beforeEach(() => {
    liveRegistry = registryBytes(REGISTRY, TREASURY);
    publishCommands = [publish, makeImmutable];
    vi.stubGlobal('fetch', (_url: string, init: { body: string }) => {
      const { query, variables } = JSON.parse(init.body) as {
        query: string;
        variables: { id?: string; digest?: string };
      };
      const data = {
        chainIdentifier: CHAIN_ID,
        ...(variables.id === undefined ? {} : { object: liveObject(variables.id, query) }),
        ...(variables.digest === undefined ? {} : { transaction: { effects: liveEffects } }),
      };
      return Promise.resolve(Response.json({ data }));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const verify = (file: DepositVectorFile): Promise<void> =>
    verifySuiFile(file, 'https://graphql.invalid', TREASURY);

  it('accepts a Registry with the recorded bytes and the scheme treasury', async () => {
    await expect(verify(recordedFile(liveRegistry))).resolves.toBeUndefined();
  });

  it('refuses recorded Registry bytes that differ from the live ones', async () => {
    const file = recordedFile(registryBytes(REGISTRY, OTHER_TREASURY));

    await expect(verify(file)).rejects.toThrow(/drifted/);
  });

  it('refuses a file that leaves out the bytes of a Registry with a treasury', async () => {
    await expect(verify(recordedFile())).rejects.toThrow(/drifted/);
  });

  it('refuses a Registry whose treasury is not the one in the scheme record', async () => {
    liveRegistry = registryBytes(REGISTRY, OTHER_TREASURY);

    await expect(verify(recordedFile(liveRegistry))).rejects.toThrow(/treasury/);
  });

  it('accepts a file recorded from a Registry that holds only its id', async () => {
    liveRegistry = registryBytes(REGISTRY);

    await expect(verify(recordedFile())).resolves.toBeUndefined();
  });

  it.each([
    ['records the package as upgradeable', { immutable: false }],
    ['leaves out whether the package is immutable', {}],
  ])('refuses a file that %s next to Registry bytes', async (_case, proof) => {
    const file = recordedFile(liveRegistry, proof);

    await expect(verify(file)).rejects.toThrow(/does not record package/);
  });

  it.each([
    ['transfers the cap', [publish, transferCap]],
    ['has a command after make_immutable', [publish, makeImmutable, transferCap]],
    ['makes another cap immutable', [publish, { ...makeImmutable, arguments: [{ cmd: 1 }] }]],
    [
      'calls another function',
      [publish, { ...makeImmutable, function: { fullyQualifiedName: '0x3::a::make_immutable' } }],
    ],
  ])('refuses a package whose publish transaction %s', async (_case, commands) => {
    publishCommands = commands;

    await expect(verify(recordedFile(liveRegistry))).rejects.toThrow(/not proven immutable/);
  });

  it('refuses a package whose publish transaction cannot be read', async () => {
    publishCommands = undefined;

    await expect(verify(recordedFile(liveRegistry))).rejects.toThrow(/not proven immutable/);
  });

  describe('with a proof', () => {
    const change = (amount: string, coin = SUI_COIN, address = SUI_DEPOSIT): object => ({
      owner: { address },
      coinType: { repr: coin },
      amount,
    });
    const verifyProof = (kind: ProofEntry['kind'], coin?: string): Promise<void> =>
      verify(recordedFile(liveRegistry, { immutable: true }, [{ kind, tx: kind }], coin));

    describe('of a payment', () => {
      const pay = (...nodes: object[]): void => {
        liveEffects = { status: 'SUCCESS', balanceChanges: { nodes } };
      };

      it.each([
        ['SUI', undefined, change('10001')],
        ['a token', USDC_COIN, change('10001', USDC_COIN)],
      ])('accepts one that credits the deposit in %s', async (_asset, coin, credit) => {
        pay(change('-10001', coin, OTHER_TREASURY), credit);

        await expect(verifyProof('payment', coin)).resolves.toBeUndefined();
      });

      it.each([
        ['credits another address', change('10001', SUI_COIN, OTHER_TREASURY)],
        ['takes money from the deposit', change('-10001')],
        ['leaves the deposit as it was', change('0')],
        ['credits another coin', change('10001', USDC_COIN)],
      ])('refuses one that %s', async (_case, credit) => {
        pay(credit);

        await expect(verifyProof('payment')).rejects.toThrow(
          `payment tx payment did not credit ${SUI_DEPOSIT}`,
        );
      });

      it('refuses one that failed', async () => {
        liveEffects = { status: 'FAILURE', balanceChanges: { nodes: [change('10001')] } };

        await expect(verifyProof('payment')).rejects.toThrow('payment tx payment failed or missing');
      });
    });

    describe('of a sweep', () => {
      const json = { registry: REGISTRY, deposit: SUI_DEPOSIT };
      const sweep = (event: object, ...nodes: object[]): void => {
        liveEffects = {
          status: 'SUCCESS',
          balanceChanges: { nodes },
          events: { nodes: [{ contents: event }] },
        };
      };
      const swept = { type: { repr: `${PACKAGE}::deposit::Swept` }, json };

      it('accepts one that takes the money out and names the deposit in its event', async () => {
        sweep(swept, change('-10001'), change('9950', SUI_COIN, OTHER_TREASURY));

        await expect(verifyProof('sweep')).resolves.toBeUndefined();
      });

      it.each([
        ['of another deposit', { ...swept, json: { ...json, deposit: OTHER_TREASURY } }],
        ['of another Registry', { ...swept, json: { ...json, registry: OTHER_TREASURY } }],
        ['of another package', { ...swept, type: { repr: `${OTHER_TREASURY}::deposit::Swept` } }],
        ['that is not a sweep', { ...swept, type: { repr: `${PACKAGE}::deposit::Deferred` } }],
      ])('refuses the event %s', async (_case, event) => {
        sweep(event, change('-10001'));

        await expect(verifyProof('sweep')).rejects.toThrow(
          `sweep tx sweep has no Swept event for ${SUI_DEPOSIT}`,
        );
      });

      it.each([
        ['a direct payment, which passes the deposit by', []],
        ['one that takes out another coin', [change('-10001', USDC_COIN)]],
      ])('refuses %s', async (_case, changes) => {
        sweep(swept, ...changes);

        await expect(verifyProof('sweep')).rejects.toThrow(
          `sweep tx sweep took nothing out of ${SUI_DEPOSIT}`,
        );
      });
    });
  });
});

interface SolanaReply {
  readonly version: 0 | 1;
  readonly transaction: { readonly message: { readonly accountKeys: readonly string[] } };
  readonly meta: {
    readonly err: unknown;
    readonly preBalances: readonly number[];
    readonly postBalances: readonly number[];
    readonly logMessages?: readonly string[];
  } & Readonly<Record<string, unknown>>;
}

describe('verifySolanaFile', () => {
  const PROGRAM = '5aWmXKYqdefpqHNAjMrg4pSJVrMP85ikTDQvE4xE4PNq';
  const OTHER_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const DEPOSIT = '5mdVVq84FtDhEBULjzc9XmXG2p64QrJLZ2XLTtdFvcn';
  const TOKEN_ACCOUNT = '7MK2BVwp6Hojip11QYdNhefTcRThr7jzvsRjTEvjb6YR';
  const DIGEST = `0x${'5a'.repeat(32)}`;
  const DESTINATION = `0x${'0d'.repeat(32)}`;
  let live: SolanaReply;

  const verify = (kind: ProofEntry['kind'], extras: Readonly<Record<string, unknown>> = {}): Promise<void> =>
    verifySolanaFile(
      {
        fileVersion: 1,
        scheme: 'solana/1',
        network: 'solana:test',
        anchor: `0x${bytesToHex(decodeBase58(PROGRAM))}`,
        generatedFrom: `${'0'.repeat(40)}+test`,
        cases: [
          {
            name: 'native-no-terms',
            id: 'zkpay1test',
            network: 'solana:test',
            digest: DIGEST,
            destination: DESTINATION,
            anchorCheck: { status: 'verified' },
            deposit: DEPOSIT,
            extras,
            provedBy: [{ kind, tx: kind }],
          },
        ],
      },
      ['https://rpc.invalid'],
    );

  beforeEach(() => {
    vi.stubGlobal('fetch', (_url: string, init: { body: string }) => {
      const { method, params } = JSON.parse(init.body) as {
        method: string;
        params: readonly [string?, { readonly maxSupportedTransactionVersion: number }?];
      };
      const newest = params[1]?.maxSupportedTransactionVersion ?? 0;
      const reply =
        method === 'getTransaction' && live.version > newest
          ? { error: { message: 'Transaction version (1) is not supported by the requesting client' } }
          : { result: method === 'getTransaction' ? live : 'genesis' };
      return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, ...reply }));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const move = (account: string, before: number, after: number): SolanaReply => ({
    version: 0,
    transaction: { message: { accountKeys: ['payer', account] } },
    meta: { err: null, preBalances: [9, before], postBalances: [9, after] },
  });
  const moveTokens = (account: string, before: string, after: string): SolanaReply => {
    const holds = (amount: string): object[] => [{ accountIndex: 2, uiTokenAmount: { amount } }];
    return {
      version: 0,
      transaction: { message: { accountKeys: ['payer', DEPOSIT, account] } },
      meta: {
        err: null,
        preBalances: [9, 0, 5],
        postBalances: [9, 0, 5],
        preTokenBalances: holds(before),
        postTokenBalances: holds(after),
      },
    };
  };

  describe('with a payment', () => {
    it('accepts SOL for the deposit', async () => {
      live = move(DEPOSIT, 0, 2_000_000);

      await expect(verify('payment')).resolves.toBeUndefined();
    });

    it('accepts tokens for the token account of the deposit', async () => {
      live = moveTokens(TOKEN_ACCOUNT, '0', '10001');

      await expect(verify('payment', { ata: TOKEN_ACCOUNT })).resolves.toBeUndefined();
    });

    it('accepts one in a transaction of version 1', async () => {
      live = { ...move(DEPOSIT, 0, 2_000_000), version: 1 };

      await expect(verify('payment')).resolves.toBeUndefined();
    });

    it('accepts one whose deposit comes from an address lookup table', async () => {
      const { meta } = move(DEPOSIT, 0, 2_000_000);
      live = {
        version: 0,
        transaction: { message: { accountKeys: ['payer'] } },
        meta: { ...meta, loadedAddresses: { writable: [DEPOSIT], readonly: [] } },
      };

      await expect(verify('payment')).resolves.toBeUndefined();
    });

    it.each([
      ['credits another address', move(OTHER_PROGRAM, 0, 2_000_000), {}],
      ['takes SOL from the deposit', move(DEPOSIT, 2_000_000, 1_000_000), {}],
      ['leaves the SOL of the deposit as it was', move(DEPOSIT, 2_000_000, 2_000_000), {}],
      ['credits another token account', moveTokens(OTHER_PROGRAM, '0', '1'), { ata: TOKEN_ACCOUNT }],
      ['takes tokens from the deposit', moveTokens(TOKEN_ACCOUNT, '2', '1'), { ata: TOKEN_ACCOUNT }],
      ['leaves the tokens as they were', moveTokens(TOKEN_ACCOUNT, '2', '2'), { ata: TOKEN_ACCOUNT }],
    ])('refuses one that %s', async (_case, reply, extras) => {
      live = reply;

      await expect(verify('payment', extras)).rejects.toThrow(`payment tx payment did not credit ${DEPOSIT}`);
    });

    it('refuses one that failed', async () => {
      const { meta, ...reply } = move(DEPOSIT, 0, 2_000_000);
      live = { ...reply, meta: { ...meta, err: 'AccountInUse' } };

      await expect(verify('payment')).rejects.toThrow('payment tx payment failed or missing');
    });
  });

  describe('with a sweep', () => {
    const SWEPT = Buffer.from('zkpay.swept').toString('base64');
    const DEFERRED = Buffer.from('zkpay.deferred').toString('base64');
    const encode = (hex: string): string => Buffer.from(hex.slice(2), 'hex').toString('base64');
    const record = (digest: string, destination: string, tag = SWEPT): string =>
      `Program data: ${tag} AQ== ${encode(`0x${'00'.repeat(32)}`)} ${encode(digest)} ${encode(destination)} 3iYAAAAAAAA= MwAAAAAAAAA= AA==`;
    const log = (reply: SolanaReply, ...logMessages: string[]): void => {
      live = { ...reply, meta: { ...reply.meta, logMessages } };
    };
    const emptied = move(DEPOSIT, 2_000_000, 0);

    it.each([
      ['SOL', emptied, {}],
      ['tokens', moveTokens(TOKEN_ACCOUNT, '10001', '0'), { ata: TOKEN_ACCOUNT }],
    ])('accepts one that takes %s out and names the digest and the destination', async (_asset, reply, extras) => {
      log(
        reply,
        `Program ${PROGRAM} invoke [1]`,
        `Program ${OTHER_PROGRAM} invoke [2]`,
        `Program ${OTHER_PROGRAM} success`,
        'Program log: success',
        record(DIGEST, DESTINATION),
        `Program ${PROGRAM} success`,
      );

      await expect(verify('sweep', extras)).resolves.toBeUndefined();
    });

    it.each([
      ['of another digest', PROGRAM, record(`0x${'5b'.repeat(32)}`, DESTINATION)],
      ['of another destination', PROGRAM, record(DIGEST, `0x${'0c'.repeat(32)}`)],
      ['of another program', OTHER_PROGRAM, record(DIGEST, DESTINATION)],
      ['of money that stays', PROGRAM, record(DIGEST, DESTINATION, DEFERRED)],
    ])('refuses the record %s', async (_case, program, line) => {
      log(
        emptied,
        `Program ${PROGRAM} invoke [1]`,
        `Program ${PROGRAM} success`,
        `Program ${program} invoke [1]`,
        line,
        `Program ${program} success`,
      );

      await expect(verify('sweep')).rejects.toThrow(`sweep tx sweep has no Swept record for ${DEPOSIT}`);
    });

    it('refuses the record of a program that ours calls', async () => {
      log(
        emptied,
        `Program ${PROGRAM} invoke [1]`,
        `Program ${OTHER_PROGRAM} invoke [2]`,
        record(DIGEST, DESTINATION),
        `Program ${OTHER_PROGRAM} success`,
        `Program ${PROGRAM} success`,
      );

      await expect(verify('sweep')).rejects.toThrow(`sweep tx sweep has no Swept record for ${DEPOSIT}`);
    });

    it.each([
      ['a direct payment, which passes the deposit by', move(OTHER_PROGRAM, 0, 0), {}],
      ['one that takes out SOL instead of the token', emptied, { ata: TOKEN_ACCOUNT }],
    ])('refuses %s', async (_case, reply, extras) => {
      log(
        reply,
        `Program ${PROGRAM} invoke [1]`,
        record(DIGEST, DESTINATION),
        `Program ${PROGRAM} success`,
      );

      await expect(verify('sweep', extras)).rejects.toThrow(`sweep tx sweep took nothing out of ${DEPOSIT}`);
    });
  });
});

describe('verifyEip155File', () => {
  const FACTORY = `0x${'a1'.repeat(20)}`;
  const DEPOSIT = `0x${'0e'.repeat(20)}`;
  const DESTINATION = `0x${'0d'.repeat(20)}`;
  const TOKEN = `0x${'e5'.repeat(20)}`;
  const OTHER = `0x${'99'.repeat(20)}`;
  const NATIVE = `0x${'00'.repeat(20)}`;
  const ENDPOINTS = ['https://first.invalid', 'https://second.invalid'];
  const TOPICS = {
    Transfer: '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
    Swept: '0x3a9f854b966958980af5af0656c8e343c5d6d49814b5d120884ba0673447ab18',
    Received: '0xfed0d2c2ce3cacac52fef6eb068af4ccc3538a7ad5069f685e05dafe7f2d12f0',
  };
  let replies: Record<string, unknown>;
  let endpointsWithIt: readonly string[];

  const verify = (kind: ProofEntry['kind'], token?: string): Promise<void> =>
    verifyEip155File(
      {
        fileVersion: 1,
        scheme: 'eip155/1',
        network: 'eip155:11155111',
        anchor: FACTORY,
        generatedFrom: `${'0'.repeat(40)}+test`,
        cases: [
          {
            name: 'native-no-terms',
            id: mint(1, FACTORY, DESTINATION, token?.slice(2)),
            network: 'eip155:11155111',
            digest: `0x${'00'.repeat(32)}`,
            destination: DESTINATION,
            anchorCheck: { status: 'verified' },
            deposit: DEPOSIT,
            provedBy: [{ kind, tx: kind }],
          },
        ],
      },
      ENDPOINTS,
    );
  const log = (name: keyof typeof TOPICS, address: string, ...indexed: string[]): object => ({
    address,
    topics: [TOPICS[name], ...indexed.map((each) => `0x${each.slice(2).padStart(64, '0')}`)],
    data: '0x2711',
  });
  const land = (...logs: object[]): void => {
    replies = { eth_getTransactionReceipt: { status: '0x1', logs } };
  };

  beforeEach(() => {
    endpointsWithIt = ENDPOINTS;
    vi.stubGlobal('fetch', (url: string, init: { body: string }) => {
      const { method } = JSON.parse(init.body) as { method: string };
      const result = endpointsWithIt.includes(url) ? (replies[method] ?? null) : null;
      return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result }));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('with a payment', () => {
    const send = (to: string, value: string): void => {
      land();
      replies['eth_getTransactionByHash'] = { to, value };
    };

    it('accepts the native coin for the deposit, also when only the second endpoint has it', async () => {
      send(DEPOSIT, '0x1');
      endpointsWithIt = ['https://second.invalid'];

      await expect(verify('payment')).resolves.toBeUndefined();
    });

    it('accepts the token for the deposit', async () => {
      land(log('Transfer', TOKEN, OTHER, DEPOSIT));

      await expect(verify('payment', TOKEN)).resolves.toBeUndefined();
    });

    it.each([
      ['pays another address', () => { send(OTHER, '0x1'); }, undefined],
      ['pays nothing', () => { send(DEPOSIT, '0x0'); }, undefined],
      ['pays a token instead', () => { land(log('Transfer', TOKEN, OTHER, DEPOSIT)); }, undefined],
      ['pays another token', () => { land(log('Transfer', OTHER, OTHER, DEPOSIT)); }, TOKEN],
      ['pays the token to another address', () => { land(log('Transfer', TOKEN, DEPOSIT, OTHER)); }, TOKEN],
      [
        'pays none of the token',
        () => { land({ ...log('Transfer', TOKEN, OTHER, DEPOSIT), data: '0x0' }); },
        TOKEN,
      ],
    ])('refuses one that %s', async (_case, arrange, token) => {
      arrange();

      await expect(verify('payment', token)).rejects.toThrow(`payment tx payment did not credit ${DEPOSIT}`);
    });

    it('refuses one that no endpoint has', async () => {
      send(DEPOSIT, '0x1');
      endpointsWithIt = [];

      await expect(verify('payment')).rejects.toThrow(/failed or missing/);
    });

    it('refuses one that failed', async () => {
      replies = {
        eth_getTransactionReceipt: { status: '0x0', logs: [] },
        eth_getTransactionByHash: { to: DEPOSIT, value: '0x1' },
      };

      await expect(verify('payment')).rejects.toThrow(/failed or missing/);
    });
  });

  describe('with a sweep', () => {
    it.each([
      ['the native coin', undefined, NATIVE],
      ['the token', TOKEN, TOKEN],
    ])('accepts one of %s', async (_asset, token, asset) => {
      land(log('Swept', FACTORY, DEPOSIT, asset, DESTINATION));

      await expect(verify('sweep', token)).resolves.toBeUndefined();
    });

    it.each([
      ['of another deposit', log('Swept', FACTORY, OTHER, NATIVE, DESTINATION)],
      ['of another asset', log('Swept', FACTORY, DEPOSIT, TOKEN, DESTINATION)],
      ['for another destination', log('Swept', FACTORY, DEPOSIT, NATIVE, OTHER)],
      ['of another contract', log('Swept', OTHER, DEPOSIT, NATIVE, DESTINATION)],
      ['of a payment', log('Received', FACTORY, DEPOSIT, NATIVE, DESTINATION)],
    ])('refuses the log %s', async (_case, line) => {
      land(line);

      await expect(verify('sweep')).rejects.toThrow(`sweep tx sweep has no Swept log for ${DEPOSIT}`);
    });

    it('refuses a direct payment, which passes the deposit by', async () => {
      land(
        log('Received', FACTORY, DEPOSIT, OTHER, NATIVE),
        log('Swept', FACTORY, DEPOSIT, NATIVE, DESTINATION),
      );

      await expect(verify('sweep')).rejects.toThrow(`sweep tx sweep took nothing out of ${DEPOSIT}`);
    });
  });
});

describe('listEndpoints', () => {
  const publicUrls = { 'eip155:1': ['https://a.invalid', 'https://b.invalid'] };

  it('lists every public endpoint of the network', () => {
    expect(listEndpoints('eip155:1', {}, publicUrls)).toEqual(publicUrls['eip155:1']);
  });

  it('uses only the override when there is one', () => {
    const overrides = { 'eip155:1': 'https://own.invalid' };

    expect(listEndpoints('eip155:1', overrides, publicUrls)).toEqual(['https://own.invalid']);
  });

  it('refuses a network without an endpoint', () => {
    expect(() => listEndpoints('eip155:2', {}, publicUrls)).toThrow('eip155:2');
  });
});
