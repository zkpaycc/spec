import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeBase58, bytesToHex } from './derive.ts';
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

function recordedFile(
  contentsBase64?: string,
  proof: { readonly immutable?: boolean } = contentsBase64 === undefined ? {} : { immutable: true },
  provedBy?: readonly ProofEntry[],
): DepositVectorFile {
  return {
    fileVersion: 1,
    scheme: 'sui/1',
    network: 'sui:testnet',
    anchor: REGISTRY,
    generatedFrom: `${'0'.repeat(40)}+test`,
    cases: [
      {
        name: 'native-coin-no-terms',
        id: 'zkpay1test',
        network: 'sui:testnet',
        digest: `0x${'00'.repeat(32)}`,
        destination: `0x${'0d'.repeat(32)}`,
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

  describe('with a payment', () => {
    const paid = (address: string, amount: string): void => {
      liveEffects = { status: 'SUCCESS', balanceChanges: { nodes: [{ owner: { address }, amount }] } };
    };
    const verifyPayment = (): Promise<void> =>
      verify(recordedFile(liveRegistry, { immutable: true }, [{ kind: 'payment', tx: 'payment' }]));

    it('accepts one that credits the deposit', async () => {
      paid(SUI_DEPOSIT, '10001');

      await expect(verifyPayment()).resolves.toBeUndefined();
    });

    it.each([
      ['credits another address', OTHER_TREASURY, '10001'],
      ['takes money from the deposit', SUI_DEPOSIT, '-10001'],
    ])('refuses one that %s', async (_case, address, amount) => {
      paid(address, amount);

      await expect(verifyPayment()).rejects.toThrow(`payment tx payment did not credit ${SUI_DEPOSIT}`);
    });
  });

  describe('with a sweep', () => {
    const swept = { registry: REGISTRY, deposit: SUI_DEPOSIT };
    const emit = (repr: string, json: object): void => {
      liveEffects = { status: 'SUCCESS', events: { nodes: [{ contents: { type: { repr }, json } }] } };
    };
    const verifySweep = (): Promise<void> =>
      verify(recordedFile(liveRegistry, { immutable: true }, [{ kind: 'sweep', tx: 'sweep' }]));

    it('accepts one whose event names the deposit', async () => {
      emit(`${PACKAGE}::deposit::Swept`, swept);

      await expect(verifySweep()).resolves.toBeUndefined();
    });

    it.each([
      ['of another deposit', `${PACKAGE}::deposit::Swept`, { ...swept, deposit: OTHER_TREASURY }],
      ['of another Registry', `${PACKAGE}::deposit::Swept`, { ...swept, registry: OTHER_TREASURY }],
      ['of another package', `${OTHER_TREASURY}::deposit::Swept`, swept],
    ])('refuses the event %s', async (_case, repr, json) => {
      emit(repr, json);

      await expect(verifySweep()).rejects.toThrow(`sweep tx sweep has no Swept event for ${SUI_DEPOSIT}`);
    });
  });
});

describe('verifySolanaFile', () => {
  const PROGRAM = '5aWmXKYqdefpqHNAjMrg4pSJVrMP85ikTDQvE4xE4PNq';
  const OTHER_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
  const DEPOSIT = '5mdVVq84FtDhEBULjzc9XmXG2p64QrJLZ2XLTtdFvcn';
  const TOKEN_ACCOUNT = '7MK2BVwp6Hojip11QYdNhefTcRThr7jzvsRjTEvjb6YR';
  const DIGEST = `0x${'5a'.repeat(32)}`;
  const DESTINATION = `0x${'0d'.repeat(32)}`;
  let live: object;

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
      const { method } = JSON.parse(init.body) as { method: string };
      const result = method === 'getTransaction' ? live : 'genesis';
      return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result }));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('with a payment', () => {
    const move = (account: string, before: number, after: number): void => {
      live = {
        transaction: { message: { accountKeys: ['payer', account] } },
        meta: { err: null, preBalances: [9, before], postBalances: [9, after] },
      };
    };
    const moveTokens = (account: string, before: string, after: string): void => {
      const holds = (amount: string): object[] => [{ accountIndex: 1, uiTokenAmount: { amount } }];
      live = {
        transaction: { message: { accountKeys: ['payer', account] } },
        meta: {
          err: null,
          preBalances: [9, 5],
          postBalances: [9, 5],
          preTokenBalances: holds(before),
          postTokenBalances: holds(after),
        },
      };
    };

    it('accepts SOL for the deposit', async () => {
      move(DEPOSIT, 0, 2_000_000);

      await expect(verify('payment')).resolves.toBeUndefined();
    });

    it('accepts tokens for the token account of the deposit', async () => {
      moveTokens(TOKEN_ACCOUNT, '0', '10001');

      await expect(verify('payment', { ata: TOKEN_ACCOUNT })).resolves.toBeUndefined();
    });

    it.each([
      ['credits another address', () => { move(OTHER_PROGRAM, 0, 2_000_000); }, {}],
      ['takes SOL from the deposit', () => { move(DEPOSIT, 2_000_000, 0); }, {}],
      ['credits another token account', () => { moveTokens(OTHER_PROGRAM, '0', '1'); }, { ata: TOKEN_ACCOUNT }],
      ['takes tokens from the deposit', () => { moveTokens(TOKEN_ACCOUNT, '1', '0'); }, { ata: TOKEN_ACCOUNT }],
    ])('refuses one that %s', async (_case, arrange, extras) => {
      arrange();

      await expect(verify('payment', extras)).rejects.toThrow(`payment tx payment did not credit ${DEPOSIT}`);
    });
  });

  describe('with a sweep', () => {
    const encode = (hex: string): string => Buffer.from(hex.slice(2), 'hex').toString('base64');
    const record = (digest: string, destination: string): string =>
      `Program data: emtwYXkuc3dlcHQ= AQ== ${encode(`0x${'00'.repeat(32)}`)} ${encode(digest)} ${encode(destination)} 3iYAAAAAAAA= MwAAAAAAAAA= AA==`;
    const log = (...logMessages: string[]): void => {
      live = {
        transaction: { message: { accountKeys: ['payer'] } },
        meta: { err: null, preBalances: [9], postBalances: [9], logMessages },
      };
    };

    it('accepts one whose record names the digest and the destination', async () => {
      log(
        `Program ${PROGRAM} invoke [1]`,
        `Program ${OTHER_PROGRAM} invoke [2]`,
        `Program ${OTHER_PROGRAM} success`,
        'Program log: success',
        record(DIGEST, DESTINATION),
        `Program ${PROGRAM} success`,
      );

      await expect(verify('sweep')).resolves.toBeUndefined();
    });

    it.each([
      ['of another digest', PROGRAM, record(`0x${'5b'.repeat(32)}`, DESTINATION)],
      ['of another destination', PROGRAM, record(DIGEST, `0x${'0c'.repeat(32)}`)],
      ['of another program', OTHER_PROGRAM, record(DIGEST, DESTINATION)],
    ])('refuses the record %s', async (_case, program, line) => {
      log(
        `Program ${PROGRAM} invoke [1]`,
        `Program ${PROGRAM} success`,
        `Program ${program} invoke [1]`,
        line,
        `Program ${program} success`,
      );

      await expect(verify('sweep')).rejects.toThrow(`sweep tx sweep has no Swept record for ${DEPOSIT}`);
    });
  });
});

describe('verifyEip155File', () => {
  const DEPOSIT = `0x${'0e'.repeat(20)}`;
  const ENDPOINTS = ['https://first.invalid', 'https://second.invalid'];
  const file: DepositVectorFile = {
    fileVersion: 1,
    scheme: 'eip155/1',
    network: 'eip155:11155111',
    anchor: `0x${'a1'.repeat(20)}`,
    generatedFrom: `${'0'.repeat(40)}+test`,
    cases: [
      {
        name: 'native-no-terms',
        id: 'zkpay1test',
        network: 'eip155:11155111',
        digest: `0x${'00'.repeat(32)}`,
        destination: `0x${'0d'.repeat(20)}`,
        anchorCheck: { status: 'verified' },
        deposit: DEPOSIT,
        provedBy: [{ kind: 'payment', tx: '0x01' }],
      },
    ],
  };
  const payment: Record<string, unknown> = {
    eth_getTransactionReceipt: { status: '0x1', logs: [] },
    eth_getTransactionByHash: { to: DEPOSIT, value: '0x1' },
  };
  let endpointsWithThePayment: readonly string[];

  beforeEach(() => {
    vi.stubGlobal('fetch', (url: string, init: { body: string }) => {
      const { method } = JSON.parse(init.body) as { method: string };
      const result = endpointsWithThePayment.includes(url) ? payment[method] : null;
      return Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result }));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('accepts a payment that only the second endpoint has', async () => {
    endpointsWithThePayment = ['https://second.invalid'];

    await expect(verifyEip155File(file, ENDPOINTS)).resolves.toBeUndefined();
  });

  it('refuses a payment that no endpoint has', async () => {
    endpointsWithThePayment = [];

    await expect(verifyEip155File(file, ENDPOINTS)).rejects.toThrow(/failed or missing/);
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
