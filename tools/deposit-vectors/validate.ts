import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { implementationAddress, type Eip155Record } from '../eip155-anchor.ts';
import type { DepositVectorCase, DepositVectorFile } from './drivers/types.ts';
import {
  bytesToHex,
  decodeBase58,
  decodeReferenceId,
  deriveEip155Deposit,
  deriveSolanaAta,
  deriveSolanaDeposit,
  deriveSuiDeposit,
  deterministicVectorNonceHex,
  hexToBytes,
  strip0x,
} from './derive.ts';

const FORBIDDEN_REFERENCE_IMPORT_RE =
  /(?:from\s+['"]|import\s*\(\s*['"])(@zkpay\/|viem|@solana\/|@mysten\/|tronweb|ethers)/;

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const REFERENCE_FILE = path.join(import.meta.dirname, 'derive.ts');

export interface DepositVectorFailure {
  readonly file: string;
  readonly pointer: string;
  readonly message: string;
}

export function checkReferenceIsolation(source: string): DepositVectorFailure[] {
  const forbidden = FORBIDDEN_REFERENCE_IMPORT_RE.exec(source)?.[1];
  return forbidden === undefined
    ? []
    : [
        {
          file: REFERENCE_FILE,
          pointer: '/imports',
          message: `the reference derivation must not import "${forbidden}"`,
        },
      ];
}

function listVectorFiles(depositDir: string): string[] {
  const files: string[] = [];
  for (const dirEntry of fs.readdirSync(depositDir, { withFileTypes: true })) {
    if (!dirEntry.isDirectory()) continue;
    const sub = path.join(depositDir, dirEntry.name);
    for (const fileEntry of fs.readdirSync(sub, { withFileTypes: true })) {
      if (fileEntry.isFile() && fileEntry.name.endsWith('.json')) {
        files.push(path.join(sub, fileEntry.name));
      }
    }
  }
  return files.sort();
}

function formatAjvErr(err: ErrorObject): { pointer: string; message: string } {
  return {
    pointer: err.instancePath.length > 0 ? err.instancePath : '/',
    message: err.message ?? err.keyword,
  };
}

interface SchemeSummary {
  readonly deployments: readonly { readonly caip2: string; readonly anchor: string }[];
}

function readScheme(repoRoot: string, scheme: string): SchemeSummary | undefined {
  const file = path.join(repoRoot, 'schemes', `${scheme.replace('/', '-')}.json`);
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as SchemeSummary;
}

function readEip155Implementation(repoRoot: string): Uint8Array {
  const record = readScheme(repoRoot, 'eip155/1') as Eip155Record;
  return hexToBytes(strip0x(implementationAddress(record)));
}

interface SuiRecord {
  readonly deployments: readonly { readonly caip2: string; readonly package_id: string }[];
  readonly artifacts: readonly {
    readonly name: string;
    readonly sha256: string;
    readonly native_hash: string;
  }[];
}

interface RecordedSuiPackage {
  readonly modulesBase64: { readonly deposit: string };
}

/** Rebuilds `modules.json` from the published code, as check 4 of `recovery/sui.md` does. */
function hashSuiModules(packageId: string, code: string, nativeHash: string): string {
  const unpublished = Buffer.from(code, 'base64')
    .toString('hex')
    .replaceAll(strip0x(packageId), '0'.repeat(64));
  const modulesJson = {
    modules: [Buffer.from(unpublished, 'hex').toString('base64')],
    dependencies: ['1', '2'].map((id) => `0x${id.padStart(64, '0')}`),
    digest: [...hexToBytes(nativeHash.replace('sui-package-digest:0x', ''))],
  };
  return createHash('sha256').update(`${JSON.stringify(modulesJson)}\n`).digest('hex');
}

function findSuiPackageProblem(
  { deployments, artifacts }: SuiRecord,
  { network, chainRead }: DepositVectorCase,
): string | undefined {
  const packageId = deployments.find(({ caip2 }) => caip2 === network)?.package_id;
  const modulesJson = artifacts.find(({ name }) => name === 'modules.json');
  if (packageId === undefined || modulesJson === undefined) {
    return `the scheme record has no package on ${network} or no modules.json`;
  }
  const packages = chainRead?.['getPackage'] as Record<string, RecordedSuiPackage> | undefined;
  const code = packages?.[packageId]?.modulesBase64.deposit;
  if (code === undefined) return `the case does not read package ${packageId} of the scheme record`;
  const sha256 = hashSuiModules(packageId, code, modulesJson.native_hash);
  if (sha256 === modulesJson.sha256) return undefined;
  return `the code gives modules.json ${sha256}, the scheme record has ${modulesJson.sha256}`;
}

function deployedAnchorHex(repoRoot: string, scheme: string, network: string): string | undefined {
  const anchor = readScheme(repoRoot, scheme)?.deployments.find((d) => d.caip2 === network)?.anchor;
  if (anchor === undefined) return undefined;
  return scheme.startsWith('solana/')
    ? `0x${bytesToHex(decodeBase58(anchor))}`
    : anchor.toLowerCase();
}

export function validateDepositVectors(options?: {
  readonly repoRoot?: string;
  readonly depositDir?: string;
}): { readonly checkedFiles: readonly string[]; readonly failures: readonly DepositVectorFailure[] } {
  const repoRoot = options?.repoRoot ?? REPO_ROOT;
  const depositDir = options?.depositDir ?? path.join(REPO_ROOT, 'vectors', 'deposit');
  const schemaPath = path.join(depositDir, 'schema.json');

  const failures: DepositVectorFailure[] = checkReferenceIsolation(
    fs.readFileSync(REFERENCE_FILE, 'utf8'),
  );
  const schemaJson = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as Record<string, unknown>;
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormatsModule.default(ajv);
  const validate = ajv.compile<DepositVectorFile>(schemaJson);

  const files = listVectorFiles(depositDir);
  for (const absFile of files) {
    const relFile = path.relative(repoRoot, absFile);
    const parsed: unknown = JSON.parse(fs.readFileSync(absFile, 'utf8'));
    if (!validate(parsed)) {
      for (const err of validate.errors ?? []) {
        const f = formatAjvErr(err);
        failures.push({ file: relFile, pointer: f.pointer, message: f.message });
      }
      continue;
    }

    const expectedFolder = parsed.scheme.replace('/', '-');
    const actualFolder = path.basename(path.dirname(absFile));
    if (actualFolder !== expectedFolder) {
      failures.push({
        file: relFile,
        pointer: '/scheme',
        message: `folder "${actualFolder}" does not match scheme "${parsed.scheme}" (expected "${expectedFolder}")`,
      });
    }

    const expectedName = `${parsed.network.replace(/:/g, '_')}.json`;
    const actualName = path.basename(absFile);
    if (actualName !== expectedName) {
      failures.push({
        file: relFile,
        pointer: '/network',
        message: `filename "${actualName}" does not match network "${parsed.network}" (expected "${expectedName}")`,
      });
    }

    const schemeAnchor = deployedAnchorHex(repoRoot, parsed.scheme, parsed.network);
    if (parsed.anchor !== schemeAnchor) {
      failures.push({
        file: relFile,
        pointer: '/anchor',
        message: `anchor ${parsed.anchor} is not the ${parsed.scheme} deployment on ${parsed.network} (${schemeAnchor ?? 'none recorded'})`,
      });
    }

    const seenNames = new Set<string>();

    for (let i = 0; i < parsed.cases.length; i += 1) {
      const c = parsed.cases[i];
      if (c === undefined) continue;
      const ptr = `/cases/${String(i)}`;

      if (seenNames.has(c.name)) {
        failures.push({ file: relFile, pointer: `${ptr}/name`, message: `duplicate case "${c.name}"` });
      }
      seenNames.add(c.name);

      if (c.network !== parsed.network) {
        failures.push({
          file: relFile,
          pointer: `${ptr}/network`,
          message: `case network "${c.network}" !== file network "${parsed.network}"`,
        });
      }

      let decoded;
      try {
        decoded = decodeReferenceId(c.id);
      } catch (err) {
        failures.push({
          file: relFile,
          pointer: `${ptr}/id`,
          message: `reference decode failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      if (decoded.digestHex !== c.digest) {
        failures.push({
          file: relFile,
          pointer: `${ptr}/digest`,
          message: `digest mismatch: decoded=${decoded.digestHex}, recorded=${c.digest}`,
        });
      }

      const decodedDestHex = `0x${bytesToHex(decoded.destination)}`;
      if (decodedDestHex !== c.destination) {
        failures.push({
          file: relFile,
          pointer: `${ptr}/destination`,
          message: `destination mismatch: decoded=${decodedDestHex}, recorded=${c.destination}`,
        });
      }

      const expectedNonce = deterministicVectorNonceHex(parsed.scheme, parsed.network, c.name);
      const actualNonce = bytesToHex(decoded.nonce);
      if (actualNonce !== expectedNonce) {
        failures.push({
          file: relFile,
          pointer: `${ptr}/id`,
          message: `non-deterministic nonce: expected ${expectedNonce}, got ${actualNonce}`,
        });
      }

      if (c.anchorCheck.status === 'verified') {
        const decodedAnchorHex = `0x${bytesToHex(decoded.anchor)}`;
        if (decodedAnchorHex !== parsed.anchor) {
          failures.push({
            file: relFile,
            pointer: `${ptr}/id`,
            message: `verified case anchor ${decodedAnchorHex} !== file anchor ${parsed.anchor}`,
          });
        }

        if (parsed.scheme === 'eip155/1') {
          const derived = deriveEip155Deposit(
            decoded.anchor,
            readEip155Implementation(repoRoot),
            decoded.destination,
            decoded.digest,
          );
          if (derived.address !== c.deposit) {
            failures.push({
              file: relFile,
              pointer: `${ptr}/deposit`,
              message: `eip155/1 reference derivation mismatch: computed=${derived.address}, recorded=${String(c.deposit)}`,
            });
          }
        } else if (parsed.scheme === 'solana/1') {
          if (c.chainRead === undefined) {
            failures.push({
              file: relFile,
              pointer: `${ptr}/chainRead`,
              message: 'solana/1 case missing chainRead',
            });
          }
          const derived = deriveSolanaDeposit(decoded.anchor, decoded.destination, decoded.digest);
          if (derived.address !== c.deposit) {
            failures.push({
              file: relFile,
              pointer: `${ptr}/deposit`,
              message: `solana/1 reference PDA mismatch: computed=${derived.address}, recorded=${String(c.deposit)}`,
            });
          }
          const ataExtra = c.extras?.['ata'];
          const tokenProgramExtra = c.extras?.['tokenProgram'];
          const mintExtra = c.extras?.['mint'];
          if (
            typeof ataExtra === 'string' &&
            typeof tokenProgramExtra === 'string' &&
            typeof mintExtra === 'string'
          ) {
            const derivedAta = deriveSolanaAta(
              derived.raw,
              decodeBase58(tokenProgramExtra),
              decodeBase58(mintExtra),
            );
            if (derivedAta.address !== ataExtra) {
              failures.push({
                file: relFile,
                pointer: `${ptr}/extras/ata`,
                message: `solana/1 reference ATA mismatch: computed=${derivedAta.address}, recorded=${ataExtra}`,
              });
            }
          }
        } else if (parsed.scheme === 'sui/1') {
          if (c.chainRead === undefined) {
            failures.push({
              file: relFile,
              pointer: `${ptr}/chainRead`,
              message: 'sui/1 case missing chainRead',
            });
          }
          const derived = deriveSuiDeposit(decoded.anchor, decoded.destination, decoded.digest);
          if (derived.address !== c.deposit) {
            failures.push({
              file: relFile,
              pointer: `${ptr}/deposit`,
              message: `sui/1 reference Blake2b mismatch: computed=${derived.address}, recorded=${String(c.deposit)}`,
            });
          }
          if (c.extras?.['registryId'] !== parsed.anchor) {
            failures.push({
              file: relFile,
              pointer: `${ptr}/extras/registryId`,
              message: `sui/1 extras.registryId mismatch: expected ${parsed.anchor}`,
            });
          }
          const suiRecord = readScheme(repoRoot, 'sui/1') as unknown as SuiRecord;
          const packageProblem = findSuiPackageProblem(suiRecord, c);
          if (packageProblem !== undefined) {
            failures.push({
              file: relFile,
              pointer: `${ptr}/chainRead/getPackage`,
              message: packageProblem,
            });
          }
        }
      }
    }
  }

  return { checkedFiles: files, failures };
}

if (import.meta.main) {
  const res = validateDepositVectors();
  if (res.failures.length > 0) {
    for (const f of res.failures) {
      console.error(`ERROR ${f.file} (${f.pointer}): ${f.message}`);
    }
    process.exit(1);
  }
  console.log(
    `deposit:validate OK (${String(res.checkedFiles.length)} vector file(s) validated against schema.json and reference derivations)`,
  );
}
