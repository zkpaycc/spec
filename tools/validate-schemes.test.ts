import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkSchemeImmutability,
  createSchemeValidator,
  validateSchemeRecord,
  validateSchemes,
  verifyContractsRelease,
  type ArtifactEntry,
  type SchemeRecord,
} from './validate-schemes.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const FILE = 'schemes/eip155-1.json';
const validate = createSchemeValidator();

function readRecord(name: string): SchemeRecord {
  return JSON.parse(readFileSync(path.join(REPO_ROOT, 'schemes', name), 'utf8')) as SchemeRecord;
}

function freeze(record: SchemeRecord): SchemeRecord {
  return {
    ...record,
    status: 'frozen',
    deployments: [],
    audits: [{ firm: 'Example', commit: 'a'.repeat(40), report_sha256: 'b'.repeat(64) }],
    pins: [{ store: 'ipfs', cid: 'bafyexample' }],
    contracts_release: { repo: 'zkpaycc/contracts', tag: 'example-1', commit: 'a'.repeat(40) },
    frozen_at: '2027-01-15T00:00:00Z',
  };
}

function changeDeployment(record: SchemeRecord, index: number, change: object): SchemeRecord {
  const deployments = record.deployments.map((d, i) => (i === index ? { ...d, ...change } : d));
  return { ...record, deployments };
}

function pointersOf(record: unknown): string[] {
  return validateSchemeRecord(record, { file: FILE, validate }).map(({ pointer }) => pointer);
}

const OTHER_ADDRESS = `0x${'1'.repeat(40)}`;
const draftEvm = readRecord('eip155-1.json');
const frozenEvm = freeze(draftEvm);
const activeEvm: SchemeRecord = { ...frozenEvm, status: 'active', deployments: draftEvm.deployments };
const frozenSolana = freeze(readRecord('solana-1.json'));
const draftSui = readRecord('sui-1.json');
const frozenSui = freeze(draftSui);

describe('validateSchemeRecord', () => {
  it.each([
    ['frozen eip155', frozenEvm],
    ['active eip155', activeEvm],
    ['frozen solana', frozenSolana],
    ['frozen sui', frozenSui],
    ['draft of a family it does not know', { ...draftEvm, scheme: 'aptos/1', family_code: 6, module: 'x' }],
    [
      'per-deployment treasury override with canonical_forwarder and artifact when top-level treasury is omitted',
      {
        ...draftSui,
        scheme: 'tvm/1',
        family_code: 4,
        treasury: undefined,
        deployments: [
          {
            caip2: 'tvm:-239',
            anchor: 'EQ_EXAMPLE',
            deploy_tx: 'abc123',
            deploy_block: 1,
            treasury: 'EQ_TREASURY',
            canonical_forwarder: 'EQ_FORWARDER',
            artifact: 'forwarder.boc',
          },
        ],
      },
    ],
  ])('accepts a %s record', (_case, record) => {
    expect(pointersOf(record)).toEqual([]);
  });

  it.each<[string, SchemeRecord, string]>([
    ['without audits', { ...frozenEvm, audits: [] }, '/audits'],
    ['without artifacts', { ...frozenEvm, artifacts: [] }, '/artifacts'],
    ['without pins', { ...frozenEvm, pins: [] }, '/pins'],
    ['without a freeze time', { ...frozenEvm, frozen_at: null }, '/frozen_at'],
    ['without a contracts release', { ...frozenEvm, contracts_release: null }, '/contracts_release'],
    ['active without deployments', { ...activeEvm, deployments: [] }, '/deployments'],
    ['without the least gas of a plain send to an EVM deposit', { ...frozenEvm, plain_send_gas_floor: null }, '/plain_send_gas_floor'],
    ['with a zero EVM treasury', { ...frozenEvm, treasury: `0x${'0'.repeat(40)}` }, '/treasury'],
    ['with a zero EVM anchor', { ...frozenEvm, anchor: { ...frozenEvm.anchor, value: `0x${'0'.repeat(40)}` } }, '/anchor/value'],
    ['without the hash of the EVM factory', { ...frozenEvm, anchor: { ...frozenEvm.anchor, factory_initcode_hash: null } }, '/anchor/factory_initcode_hash'],
    ['without the hash of the EVM implementation', { ...frozenEvm, anchor: { ...frozenEvm.anchor, implementation_initcode_hash: null } }, '/anchor/implementation_initcode_hash'],
    ['with a zero Solana treasury', { ...frozenSolana, treasury: '1'.repeat(32) }, '/treasury'],
  ])('refuses a frozen record %s', (_case, record, pointer) => {
    expect(pointersOf(record)).toContain(pointer);
  });

  it.each<[string, unknown, string]>([
    ['a malformed scheme name', { ...draftEvm, scheme: 'eip155-1' }, '/scheme'],
    ['a scheme byte that differs from the name', { ...draftEvm, scheme_byte: 2 }, '/scheme_byte'],
    ['a stranded kind that is not kebab-case', { ...draftEvm, stranded_kinds: ['ERC 721'] }, '/stranded_kinds/0'],
    ['a field a known family does not have', { ...draftEvm, unknown: true }, '/'],
    ['a treasury on Sui, where the fees stay in the contract', { ...frozenSui, treasury: `0x${'1'.repeat(64)}` }, '/'],
    ['the same artifact twice', { ...draftEvm, artifacts: [...draftEvm.artifacts, ...draftEvm.artifacts] }, `/artifacts/${String(draftEvm.artifacts.length)}/name`],
    ['an EVM factory that its creation code does not give', { ...draftEvm, anchor: { ...draftEvm.anchor, factory_initcode_hash: `0x${'1'.repeat(64)}` } }, '/anchor/value'],
    ['another salt than the EVM factory was deployed with', { ...draftEvm, anchor: { ...draftEvm.anchor, nick_proxy_salt: `0x${'1'.repeat(64)}` } }, '/anchor/value'],
    ['a deployment of another EVM factory', changeDeployment(draftEvm, 1, { anchor: OTHER_ADDRESS }), '/deployments/1/anchor'],
    ['a deployment without the treasury of its scheme', changeDeployment(draftEvm, 1, { treasury: undefined }), '/deployments/1/treasury'],
    ['a deployment with another treasury than its scheme', changeDeployment(draftEvm, 1, { treasury: OTHER_ADDRESS }), '/deployments/1/treasury'],
    ['a Sui deployment with a treasury', changeDeployment(draftSui, 0, { treasury: `0x${'1'.repeat(64)}` }), '/deployments/0/treasury'],
    ['the same network twice', { ...draftEvm, deployments: [...draftEvm.deployments, ...draftEvm.deployments] }, '/deployments/3/caip2'],
    [
      'a release without its commit',
      { ...draftEvm, contracts_release: { repo: 'zkpaycc/contracts', tag: 'eip155-1' } },
      '/contracts_release',
    ],
  ])('refuses %s', (_case, record, pointer) => {
    expect(pointersOf(record)).toContain(pointer);
  });

  it.each([
    'solanafoundation/solana-verifiable-build',
    'solanafoundation/solana-verifiable-build:latest',
    `solanafoundation/solana-verifiable-build:4.3.0@sha256:${'a'.repeat(64)}`,
    `sha256:${'a'.repeat(64)}`,
  ])('refuses the build image %s, which has no plain version tag', (image) => {
    const build = { ...frozenSolana.build, verify_image: image };

    expect(pointersOf({ ...frozenSolana, build })).toContain('/build/verify_image');
  });

  it('accepts an EVM draft before its creation code is fixed', () => {
    const anchor = { kind: 'counterfactual', value: null, nick_proxy_salt: null, factory_initcode_hash: null, implementation_initcode_hash: null };

    expect(pointersOf({ ...draftEvm, anchor, deployments: [] })).toEqual([]);
  });

  it('refuses a file name that differs from the scheme', () => {
    const options = { file: 'schemes/eip155-2.json', validate, checkFilename: true };

    expect(validateSchemeRecord(draftEvm, options)).toMatchObject([{ pointer: '/scheme' }]);
  });
});

describe('checkSchemeImmutability', () => {
  const closedEvm: SchemeRecord = { ...activeEvm, status: 'issuance-closed' };
  const [firstDeployment, ...otherDeployments] = activeEvm.deployments;

  it.each<[string, SchemeRecord, SchemeRecord]>([
    ['any edit of a draft', draftEvm, frozenEvm],
    ['an appended deployment and frozen -> active', frozenEvm, activeEvm],
    ['active -> issuance-closed', activeEvm, closedEvm],
    ['issuance-closed -> recovery-only', closedEvm, { ...closedEvm, status: 'recovery-only' }],
  ])('allows %s', (_case, base, head) => {
    expect(checkSchemeImmutability(base, head, FILE)).toEqual([]);
  });

  it.each<[string, SchemeRecord, SchemeRecord | null, string]>([
    ['an edited artifact', frozenEvm, { ...frozenEvm, artifacts: frozenEvm.artifacts.slice(1) }, '/artifacts'],
    ['an edited freeze time', frozenEvm, { ...frozenEvm, frozen_at: '2027-01-16T00:00:00Z' }, '/frozen_at'],
    ['active -> frozen', activeEvm, { ...activeEvm, status: 'frozen' }, '/status'],
    ['frozen -> draft', frozenEvm, { ...frozenEvm, status: 'draft' }, '/status'],
    ['a removed deployment', activeEvm, { ...activeEvm, deployments: otherDeployments }, '/deployments'],
    [
      'an edited deployment',
      activeEvm,
      { ...activeEvm, deployments: activeEvm.deployments.map((d) => (d === firstDeployment ? { ...d, deploy_block: 1 } : d)) },
      '/deployments/0',
    ],
    ['a deleted record', frozenEvm, null, '/'],
  ])('refuses %s', (_case, base, head, pointer) => {
    expect(checkSchemeImmutability(base, head, FILE).map((f) => f.pointer)).toEqual([pointer]);
  });
});

describe('validateSchemes', () => {
  let repoRoot: string;

  function git(...args: string[]): void {
    const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
    execFileSync('git', [...identity, ...args], { cwd: repoRoot, stdio: 'pipe' });
  }

  function writeRecord(record: SchemeRecord): void {
    writeFileSync(path.join(repoRoot, FILE), JSON.stringify(record));
  }

  beforeEach(() => {
    repoRoot = mkdtempSync(path.join(os.tmpdir(), 'zkpay-schemes-'));
    cpSync(path.join(REPO_ROOT, 'schemes'), path.join(repoRoot, 'schemes'), { recursive: true });
    writeRecord(frozenEvm);
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'frozen record');
  });

  afterEach(() => {
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('accepts the committed records', async () => {
    expect(await validateSchemes()).toEqual([]);
  });

  it('refuses a change to a record that was frozen at the base commit', async () => {
    writeRecord({ ...frozenEvm, fee_bps: 60 });

    expect(await validateSchemes({ repoRoot, baseRef: 'HEAD' })).toMatchObject([
      { file: FILE, pointer: '/fee_bps' },
    ]);
  });

  it('refuses to delete a record that was frozen at the base commit', async () => {
    rmSync(path.join(repoRoot, FILE));

    expect(await validateSchemes({ repoRoot, baseRef: 'HEAD' })).toMatchObject([
      { file: FILE, pointer: '/' },
    ]);
  });

  it('fails when the base commit does not exist', async () => {
    await expect(validateSchemes({ repoRoot, baseRef: 'missing-ref' })).rejects.toThrow();
  });
});

function describeFile(name: string, bytes: Uint8Array): ArtifactEntry {
  return { name, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.byteLength };
}

describe('contracts release verification', () => {
  const API = 'https://api.example.test/repos/zkpaycc/contracts';
  const RELEASE_COMMIT = '0123456789abcdef0123456789abcdef01234567';
  const { value: factory, nick_proxy_salt: saltFactory } = frozenEvm.anchor;
  const build = {
    factory,
    saltFactory,
    factoryInitcodeHash: frozenEvm.anchor['factory_initcode_hash'],
    implementationInitcodeHash: frozenEvm.anchor['implementation_initcode_hash'],
    treasury: frozenEvm.treasury,
  };
  const buildJson = Buffer.from(JSON.stringify(build));
  const initcodeJson = Buffer.from('{"factory":"0x60806040"}');
  const releaseAssets: Readonly<Record<string, Uint8Array>> = {
    'build.json': buildJson,
    'initcode.json': initcodeJson,
  };
  const record: SchemeRecord = {
    ...frozenEvm,
    artifacts: Object.entries(releaseAssets).map(([name, bytes]) => describeFile(name, bytes)),
    contracts_release: { repo: 'zkpaycc/contracts', tag: 'eip155-1', commit: RELEASE_COMMIT },
  };

  function verifyAgainst(
    assets: Readonly<Record<string, Uint8Array>>,
    options: { readonly tagCommit?: string; readonly record?: SchemeRecord } = {},
  ) {
    const names = Object.keys(assets);
    const responses = new Map<string, string | Buffer<ArrayBuffer>>([
      [
        `${API}/releases/tags/eip155-1`,
        JSON.stringify({
          assets: names.map((name) => ({ name, url: `${API}/releases/assets/${name}` })),
        }),
      ],
      [`${API}/commits/refs/tags/eip155-1`, JSON.stringify({ sha: options.tagCommit ?? RELEASE_COMMIT })],
      ...names.map(
        (name): [string, string | Buffer<ArrayBuffer>] => [
          `${API}/releases/assets/${name}`,
          Buffer.from(assets[name] ?? []),
        ],
      ),
    ]);
    const fetchImpl: typeof fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes('/releases/assets/')) {
        expect(new Headers(init?.headers).get('accept')).toBe('application/octet-stream');
      }
      const body = responses.get(url);
      return Promise.resolve(
        body === undefined ? new Response('Not Found', { status: 404 }) : new Response(body),
      );
    };
    return verifyContractsRelease(options.record ?? record, 'schemes/eip155-1.json', {
      apiBaseUrl: 'https://api.example.test',
      fetchImpl,
    });
  }

  it('passes when the tag commit and every recorded file match the release', async () => {
    expect(await verifyAgainst(releaseAssets)).toEqual([]);
  });

  it.each([
    ['factory', '/anchor/value'],
    ['saltFactory', '/anchor/nick_proxy_salt'],
    ['factoryInitcodeHash', '/anchor/factory_initcode_hash'],
    ['implementationInitcodeHash', '/anchor/implementation_initcode_hash'],
    ['treasury', '/treasury'],
  ])('fails when the release was built with another %s', async (field, pointer) => {
    const otherBuild = Buffer.from(JSON.stringify({ ...build, [field]: 'another' }));
    const artifacts = record.artifacts.map((artifact) =>
      artifact.name === 'build.json' ? describeFile('build.json', otherBuild) : artifact,
    );
    const failures = await verifyAgainst(
      { ...releaseAssets, 'build.json': otherBuild },
      { record: { ...record, artifacts } },
    );
    expect(failures.map((f) => f.pointer)).toEqual([pointer]);
  });

  it('fails when one byte of a release file differs', async () => {
    const failures = await verifyAgainst({
      ...releaseAssets,
      'initcode.json': Buffer.from('{"factory":"0x60806041"}'),
    });
    expect(failures.map((f) => f.pointer)).toEqual(['/artifacts/1/sha256']);
  });

  it('fails when a recorded file is missing from the release', async () => {
    const failures = await verifyAgainst({ 'build.json': buildJson });
    expect(failures.map((f) => f.pointer)).toEqual(['/artifacts/1/name']);
  });

  it('fails when the tag points to a different commit', async () => {
    const failures = await verifyAgainst(releaseAssets, { tagCommit: 'f'.repeat(40) });
    expect(failures.map((f) => f.pointer)).toEqual(['/contracts_release/commit']);
  });

  it('fails when the release does not exist', async () => {
    const failures = await verifyAgainst(releaseAssets, {
      record: {
        ...record,
        contracts_release: {
          repo: 'zkpaycc/contracts',
          tag: 'missing-tag',
          commit: RELEASE_COMMIT,
        },
      },
    });
    expect(failures.map((f) => f.message)).toEqual([
      'contracts release zkpaycc/contracts@missing-tag returned HTTP 404',
    ]);
  });
});
