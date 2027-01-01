import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { implementationAddress, isEip155Record, type Eip155Record } from '../eip155-anchor.ts';
import type { SchemeRecord } from '../validate-schemes.ts';
import { derivePublishedIds, readPublishedCode, type PublishedCode } from './drivers/sui-publish.ts';
import type { DepositVectorCase, DepositVectorFile } from './drivers/types.ts';
import {
  bytesToHex,
  decodeBase58,
  decodeReferenceId,
  deriveEip155Deposit,
  deriveSolanaAta,
  deriveSolanaDeposit,
  deriveSuiDeposit,
  deriveSuiRegistryId,
  deterministicVectorNonceHex,
  hexToBytes,
  parseSuiRegistryBcs,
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

function readScheme(repoRoot: string, scheme: string): SchemeRecord | undefined {
  const file = path.join(repoRoot, 'schemes', `${scheme.replace('/', '-')}.json`);
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as SchemeRecord;
}

function readImplementation(record: Eip155Record): Uint8Array {
  return hexToBytes(strip0x(implementationAddress(record)));
}

/** Rebuilds `modules.json` from the published code, as step 2 of `recovery/sui.md` does. */
function hashModulesJson({ modules, dependencies }: PublishedCode, nativeHash: string): string {
  const digest = [...hexToBytes(nativeHash.replace('sui-package-digest:0x', ''))];
  const modulesJson = `${JSON.stringify({ modules, dependencies, digest })}\n`;
  return createHash('sha256').update(modulesJson).digest('hex');
}

function findSuiPublishProblem(
  { deployments, artifacts }: SchemeRecord,
  { network, chainRead }: DepositVectorCase,
  registryId: string,
): string | undefined {
  const dep = deployments.find(({ caip2 }) => caip2 === network);
  const packageId = dep?.package_id;
  const rootId = dep?.root_id;
  const modulesJson = artifacts.find(({ name }) => name === 'modules.json');
  if (packageId === undefined || rootId === undefined || modulesJson?.native_hash === undefined) {
    return `the scheme record has no package/root on ${network} or no modules.json`;
  }
  const objects = chainRead?.['getObject'] as Record<string, { readonly bcs?: string } | null> | undefined;
  const bcsBase64 = objects?.[registryId]?.bcs;
  if (typeof bcsBase64 !== 'string') {
    return `the case does not include BCS contents for Registry ${registryId}`;
  }
  const parsedReg = parseSuiRegistryBcs(Buffer.from(bcsBase64, 'base64'));
  if (parsedReg === null || parsedReg.id !== registryId || parsedReg.root !== rootId) {
    return `Registry ${registryId} BCS does not match id and root ${rootId}`;
  }
  const derivedReg = deriveSuiRegistryId(hexToBytes(strip0x(rootId)), parsedReg.index).address;
  if (derivedReg !== registryId) {
    return `Registry ${registryId} does not derive from root ${rootId} index ${parsedReg.index.toString()}`;
  }
  const publishes = chainRead?.['getPublishTransaction'] as Record<string, string> | undefined;
  const publish = publishes?.[packageId];
  if (publish === undefined) {
    return `the case does not read package ${packageId} of the scheme record`;
  }
  try {
    const code = readPublishedCode(Buffer.from(publish, 'base64'), { packageId, rootId });
    const sha256 = hashModulesJson(code, modulesJson.native_hash);
    if (sha256 === modulesJson.sha256) return undefined;
    return `the code gives modules.json ${sha256}, the scheme record has ${modulesJson.sha256}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** What a lying node shows must either publish another root/package or forge Registry BCS. */
function findForeignPublishProblem(
  { deployments }: SchemeRecord,
  { network, chainRead }: DepositVectorCase,
  registryId: string,
): string | undefined {
  const rootId = deployments.find(({ caip2 }) => caip2 === network)?.root_id;
  const objects = chainRead?.['getObject'] as Record<string, { readonly bcs?: string } | null> | undefined;
  const bcsBase64 = objects?.[registryId]?.bcs;
  if (typeof bcsBase64 === 'string') {
    const parsed = parseSuiRegistryBcs(Buffer.from(bcsBase64, 'base64'));
    if (
      parsed === null ||
      parsed.id !== registryId ||
      deriveSuiRegistryId(hexToBytes(strip0x(parsed.root)), parsed.index).address !== registryId
    ) {
      return undefined;
    }
  }
  const publishes = (chainRead?.['getPublishTransaction'] ?? {}) as Record<string, string>;
  const [[packageId, publish] = ['', '']] = Object.entries(publishes);
  try {
    const published = derivePublishedIds(Buffer.from(publish, 'base64'));
    if (published.packageId === packageId && published.rootId !== rootId) return undefined;
    return `the transaction published ${published.packageId} with root ${published.rootId}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function deployedAnchorHex(
  { scheme, deployments }: SchemeRecord,
  network: string,
): string | undefined {
  const anchor = deployments.find(({ caip2 }) => caip2 === network)?.anchor;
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

    const record = readScheme(repoRoot, parsed.scheme);
    if (record === undefined) {
      failures.push({
        file: relFile,
        pointer: '/scheme',
        message: `there is no scheme record for ${parsed.scheme}`,
      });
      continue;
    }

    const schemeAnchor = deployedAnchorHex(record, parsed.network);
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

      const decodedAnchorHex = `0x${bytesToHex(decoded.anchor)}`;
      if (c.anchorCheck.status === 'verified') {
        const isValidSuiShard =
          parsed.scheme === 'sui/1' &&
          (() => {
            const rootId = record.deployments.find(({ caip2 }) => caip2 === parsed.network)?.root_id;
            if (rootId === undefined) return false;
            const rootBytes = hexToBytes(strip0x(rootId));
            for (let k = 0; k <= 1024; k += 1) {
              if (deriveSuiRegistryId(rootBytes, BigInt(k)).address === decodedAnchorHex) return true;
            }
            return false;
          })();
        if (decodedAnchorHex !== parsed.anchor && !isValidSuiShard) {
          failures.push({
            file: relFile,
            pointer: `${ptr}/id`,
            message: `verified case anchor ${decodedAnchorHex} !== file anchor ${parsed.anchor}`,
          });
        }

        if (isEip155Record(record)) {
          const derived = deriveEip155Deposit(
            decoded.anchor,
            readImplementation(record),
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
          if (c.extras?.['registryId'] !== decodedAnchorHex) {
            failures.push({
              file: relFile,
              pointer: `${ptr}/extras/registryId`,
              message: `sui/1 extras.registryId mismatch: expected ${decodedAnchorHex}`,
            });
          }
        }
      }

      if (parsed.scheme === 'sui/1' && c.anchorCheck.reason !== 'not-deployed') {
        const problem =
          c.anchorCheck.status === 'verified'
            ? findSuiPublishProblem(record, c, decodedAnchorHex)
            : findForeignPublishProblem(record, c, decodedAnchorHex);
        if (problem !== undefined) {
          failures.push({
            file: relFile,
            pointer: `${ptr}/chainRead/getPublishTransaction`,
            message: problem,
          });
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
