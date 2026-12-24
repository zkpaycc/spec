import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DepositVectorFile } from './deposit-drivers/types.ts';
import { listEndpoints, verifyEip155File, verifySuiFile } from './verify-deposit-proofs.ts';

const CHAIN_ID = '69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD';
const REGISTRY = `0x${'a1'.repeat(32)}`;
const PACKAGE = `0x${'b2'.repeat(32)}`;
const TREASURY = `0x${'c3'.repeat(32)}`;
const OTHER_TREASURY = `0x${'d4'.repeat(32)}`;
const MODULE = Buffer.from('deposit module').toString('base64');
const MAKE_IMMUTABLE = `0x${'2'.padStart(64, '0')}::package::make_immutable`;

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

/** A file without Registry bytes has the shape recorded before Registries stored a treasury. */
function recordedFile(
  contentsBase64?: string,
  proof: { readonly immutable?: boolean } = contentsBase64 === undefined ? {} : { immutable: true },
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
        deposit: `0x${'0e'.repeat(32)}`,
      },
    ],
  };
}

describe('verifySuiFile', () => {
  let liveRegistry: string;
  let publishCommands: readonly object[] | undefined;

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
        variables: { id?: string };
      };
      const data =
        variables.id === undefined
          ? { chainIdentifier: CHAIN_ID }
          : { object: liveObject(variables.id, query) };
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
