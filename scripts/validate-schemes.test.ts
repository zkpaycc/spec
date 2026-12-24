import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  checkSchemeImmutability,
  createSchemeValidator,
  validateSchemeRecord,
  validateSchemesDirectory,
  verifyContractsRelease,
  type SchemeRecord,
} from './validate-schemes.ts';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const SCHEMES_DIR = path.join(REPO_ROOT, 'schemes');
const SCHEMA_PATH = path.join(SCHEMES_DIR, 'schema.json');
const VALID_FIXTURES_DIR = path.join(SCHEMES_DIR, 'fixtures', 'valid');
const INVALID_FIXTURES_DIR = path.join(SCHEMES_DIR, 'fixtures', 'invalid');

const validate = createSchemeValidator(SCHEMA_PATH);

function loadJson(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
}

function loadSchemeRecord(filePath: string): SchemeRecord {
  return loadJson(filePath) as SchemeRecord;
}

describe('scheme records in spec/schemes/', () => {
  it('contains draft records for all six v2 schemes and no v1 eip155-0 record', async () => {
    const result = await validateSchemesDirectory({
      repoRoot: REPO_ROOT,
      schemesDir: SCHEMES_DIR,
      schemaPath: SCHEMA_PATH,
    });

    expect(result.failures).toEqual([]);
    expect(result.checkedFiles).toEqual([
      'schemes/eip155-1.json',
      'schemes/near-1.json',
      'schemes/solana-1.json',
      'schemes/sui-1.json',
      'schemes/tron-1.json',
      'schemes/tvm-1.json',
    ]);
  });
});

describe('valid scheme fixtures', () => {
  const validFiles = readdirSync(VALID_FIXTURES_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort();

  it.each(validFiles)('accepts valid fixture %s', (filename) => {
    const filePath = path.join(VALID_FIXTURES_DIR, filename);
    const failures = validateSchemeRecord(loadJson(filePath), {
      file: filename,
      validate,
    });
    expect(failures).toEqual([]);
  });
});

describe('invalid scheme fixtures', () => {
  const expectedInvalidCases: ReadonlyArray<readonly [string, string]> = [
    ['frozen-empty-audits.json', '/audits'],
    ['frozen-empty-artifacts.json', '/artifacts'],
    ['frozen-empty-pins.json', '/pins'],
    ['frozen-null-frozen-at.json', '/frozen_at'],
    ['frozen-null-contracts-release.json', '/contracts_release'],
    ['frozen-release-without-commit.json', '/contracts_release'],
    ['active-empty-deployments.json', '/deployments'],
    ['invalid-stranded-kind.json', '/stranded_kinds/0'],
    ['invalid-scheme-name.json', '/scheme'],
    ['eip155-frozen-missing-gas.json', '/fee_gas'],
    ['near-frozen-zero-gas-floors.json', '/gas_floors/native_tgas'],
    ['tvm-frozen-null-plus16.json', '/merchant_leg_bounce/plus16'],
    ['tvm-top-level-treasury.json', '/'],
    ['unknown-property-on-known-family.json', '/'],
  ];

  it('covers every fixture file under fixtures/invalid/', () => {
    const actualFiles = readdirSync(INVALID_FIXTURES_DIR)
      .filter((name) => name.endsWith('.json'))
      .sort();
    const expectedFiles = expectedInvalidCases.map(([name]) => name).sort();
    expect(actualFiles).toEqual(expectedFiles);
  });

  it.each(expectedInvalidCases)(
    'rejects invalid fixture %s (expected failure at %s)',
    (filename, expectedPointer) => {
      const filePath = path.join(INVALID_FIXTURES_DIR, filename);
      const failures = validateSchemeRecord(loadJson(filePath), {
        file: filename,
        validate,
      });
      expect(failures.length).toBeGreaterThan(0);
      expect(failures.some((f) => f.pointer === expectedPointer)).toBe(true);
    },
  );
});

describe('semantic consistency checks', () => {
  it('rejects filename mismatch, scheme_byte mismatch, duplicate artifacts and duplicate deployments', () => {
    const base = loadSchemeRecord(path.join(VALID_FIXTURES_DIR, 'eip155-1-active.json'));

    const filenameFailures = validateSchemeRecord(base, {
      file: 'schemes/eip155-2.json',
      validate,
      checkFilename: true,
    });
    expect(filenameFailures.some((f) => f.message.includes('must match scheme'))).toBe(true);

    const dupArtifact = {
      ...base,
      artifacts: [
        ...base.artifacts,
        {
          name: 'initcode.json',
          sha256: 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
          bytes: 9797,
        },
      ],
    };
    const dupArtifactFailures = validateSchemeRecord(dupArtifact, {
      file: 'dup-artifact.json',
      validate,
    });
    expect(dupArtifactFailures.some((f) => f.message.includes('duplicate artifact name'))).toBe(
      true,
    );

    const dupDeployment = {
      ...base,
      deployments: [
        ...base.deployments,
        {
          caip2: 'eip155:8453',
          anchor: '0x1111111111111111111111111111111111111111',
          deploy_tx: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          deploy_block: 9999999,
        },
      ],
    };
    const dupDeploymentFailures = validateSchemeRecord(dupDeployment, {
      file: 'dup-deployment.json',
      validate,
    });
    expect(
      dupDeploymentFailures.some((f) => f.message.includes('duplicate deployment entry')),
    ).toBe(true);

    const wrongSchemeByte = { ...base, scheme_byte: 2 };
    const schemeByteFailures = validateSchemeRecord(wrongSchemeByte, {
      file: 'wrong-byte.json',
      validate,
    });
    expect(schemeByteFailures.some((f) => f.pointer === '/scheme_byte')).toBe(true);
  });
});

describe('frozen record immutability rules', () => {
  const frozenFixture = loadSchemeRecord(path.join(VALID_FIXTURES_DIR, 'eip155-1-frozen.json'));
  const activeFixture = loadSchemeRecord(path.join(VALID_FIXTURES_DIR, 'eip155-1-active.json'));

  it('allows appending a deployment and flipping frozen -> active', () => {
    const failures = checkSchemeImmutability(
      frozenFixture,
      activeFixture,
      'schemes/eip155-1.json',
    );
    expect(failures).toEqual([]);
  });

  it('allows advancing active -> issuance-closed -> recovery-only', () => {
    const closed: SchemeRecord = { ...activeFixture, status: 'issuance-closed' };
    const recoveryOnly: SchemeRecord = { ...activeFixture, status: 'recovery-only' };

    expect(checkSchemeImmutability(activeFixture, closed, 'schemes/eip155-1.json')).toEqual([]);
    expect(checkSchemeImmutability(closed, recoveryOnly, 'schemes/eip155-1.json')).toEqual([]);
  });

  it('rejects editing artifacts on a frozen record', () => {
    const edited: SchemeRecord = {
      ...frozenFixture,
      artifacts: frozenFixture.artifacts.map((item, idx) =>
        idx === 0
          ? {
              ...item,
              sha256: 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
            }
          : item,
      ),
    };
    const failures = checkSchemeImmutability(frozenFixture, edited, 'schemes/eip155-1.json');
    expect(failures.some((f) => f.pointer === '/artifacts')).toBe(true);
  });

  it('rejects editing frozen_at on a frozen record', () => {
    const edited: SchemeRecord = {
      ...frozenFixture,
      frozen_at: '2027-01-16T00:00:00Z',
    };
    const failures = checkSchemeImmutability(frozenFixture, edited, 'schemes/eip155-1.json');
    expect(failures.some((f) => f.pointer === '/frozen_at')).toBe(true);
  });

  it('rejects editing or removing an existing deployment on a frozen record', () => {
    const mutated: SchemeRecord = {
      ...activeFixture,
      deployments: [
        {
          caip2: 'eip155:11155111',
          anchor: '0x1111111111111111111111111111111111111111',
          deploy_tx: '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
          deploy_block: 1000000,
        },
        ...(activeFixture.deployments[1] !== undefined ? [activeFixture.deployments[1]] : []),
      ],
    };
    const mutatedFailures = checkSchemeImmutability(
      activeFixture,
      mutated,
      'schemes/eip155-1.json',
    );
    expect(mutatedFailures.some((f) => f.pointer === '/deployments/0')).toBe(true);

    const shrunk: SchemeRecord = {
      ...activeFixture,
      deployments: activeFixture.deployments.slice(0, 1),
    };
    const shrunkFailures = checkSchemeImmutability(
      activeFixture,
      shrunk,
      'schemes/eip155-1.json',
    );
    expect(shrunkFailures.some((f) => f.pointer === '/deployments')).toBe(true);
  });

  it('rejects regressing status or deleting a frozen record', () => {
    const regressed: SchemeRecord = { ...activeFixture, status: 'frozen' };
    expect(
      checkSchemeImmutability(activeFixture, regressed, 'schemes/eip155-1.json').some(
        (f) => f.pointer === '/status',
      ),
    ).toBe(true);

    const backToDraft: SchemeRecord = { ...frozenFixture, status: 'draft' };
    expect(
      checkSchemeImmutability(frozenFixture, backToDraft, 'schemes/eip155-1.json').some(
        (f) => f.pointer === '/status',
      ),
    ).toBe(true);

    const deletedFailures = checkSchemeImmutability(frozenFixture, null, 'schemes/eip155-1.json');
    expect(deletedFailures.some((f) => f.message.includes('cannot delete frozen'))).toBe(true);
  });

  it('allows free edits on draft records before frozen_at is set', () => {
    const draft = loadSchemeRecord(path.join(SCHEMES_DIR, 'eip155-1.json'));
    expect(checkSchemeImmutability(draft, frozenFixture, 'schemes/eip155-1.json')).toEqual([]);
  });
});

describe('contracts release verification', () => {
  const API = 'https://api.example.test/repos/zkpaycc/contracts';
  const RELEASE_COMMIT = '0123456789abcdef0123456789abcdef01234567';
  const buildJson = Buffer.from('{"status":"draft"}');
  const initcodeJson = Buffer.from('{"factory":"0x60806040"}');
  const releaseAssets: Readonly<Record<string, Uint8Array>> = {
    'build.json': buildJson,
    'initcode.json': initcodeJson,
  };
  const frozen = loadSchemeRecord(path.join(VALID_FIXTURES_DIR, 'eip155-1-frozen.json'));
  const record: SchemeRecord = {
    ...frozen,
    artifacts: Object.entries(releaseAssets).map(([name, bytes]) => ({
      name,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.byteLength,
    })),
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

describe('frozen field values', () => {
  it('rejects all-zero treasury and anchor values on frozen schemes', () => {
    const frozenEvm = loadSchemeRecord(path.join(VALID_FIXTURES_DIR, 'eip155-1-frozen.json'));
    const zeroEvmTreasury = validateSchemeRecord(
      { ...frozenEvm, treasury: '0x0000000000000000000000000000000000000000' },
      { file: 'eip155-zero-treasury.json', validate },
    );
    expect(zeroEvmTreasury.length).toBeGreaterThan(0);

    const zeroEvmAnchor = validateSchemeRecord(
      {
        ...frozenEvm,
        anchor: {
          ...frozenEvm.anchor,
          value: '0x0000000000000000000000000000000000000000',
        },
      },
      { file: 'eip155-zero-anchor.json', validate },
    );
    expect(zeroEvmAnchor.length).toBeGreaterThan(0);

    const frozenSol = loadSchemeRecord(path.join(VALID_FIXTURES_DIR, 'solana-1-frozen.json'));
    const zeroSolTreasury = validateSchemeRecord(
      { ...frozenSol, treasury: '11111111111111111111111111111111' },
      { file: 'solana-zero-treasury.json', validate },
    );
    expect(zeroSolTreasury.length).toBeGreaterThan(0);

    const frozenSui = loadSchemeRecord(path.join(VALID_FIXTURES_DIR, 'sui-1-frozen.json'));
    const zeroSuiTreasury = validateSchemeRecord(
      { ...frozenSui, treasury: `0x${'0'.repeat(64)}` },
      { file: 'sui-zero-treasury.json', validate },
    );
    expect(zeroSuiTreasury.length).toBeGreaterThan(0);
  });

  it('requires explicit version-tagged container images and rejects @sha256 digests, :latest, and untagged refs', () => {
    const frozenSol = loadSchemeRecord(path.join(VALID_FIXTURES_DIR, 'solana-1-frozen.json'));
    const frozenNear = loadSchemeRecord(path.join(VALID_FIXTURES_DIR, 'near-1-frozen.json'));

    for (const badImage of [
      'solanafoundation/solana-verifiable-build@sha256:12fd4c0a0790f0fc41ef74b0cdb6bccc167ba6137eb1adb749bac649481c86bd',
      'solanafoundation/solana-verifiable-build:4.3.0@sha256:12fd4c0a0790f0fc41ef74b0cdb6bccc167ba6137eb1adb749bac649481c86bd',
      'solanafoundation/solana-verifiable-build:latest',
      'solanafoundation/solana-verifiable-build',
      'sha256:12fd4c0a0790f0fc41ef74b0cdb6bccc167ba6137eb1adb749bac649481c86bd',
    ]) {
      const solFailures = validateSchemeRecord(
        {
          ...frozenSol,
          build: { ...frozenSol.build, verify_image: badImage },
        },
        { file: 'solana-bad-image.json', validate },
      );
      expect(solFailures.length, `expected solana verify_image "${badImage}" to fail`).toBeGreaterThan(0);

      const nearFailures = validateSchemeRecord(
        {
          ...frozenNear,
          build: { ...frozenNear.build, image: badImage },
        },
        { file: 'near-bad-image.json', validate },
      );
      expect(nearFailures.length, `expected near image "${badImage}" to fail`).toBeGreaterThan(0);
    }
  });
});
