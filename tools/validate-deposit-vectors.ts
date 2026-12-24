import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import type { DepositVectorFile } from './deposit-drivers/types.ts';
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
} from '../vectors/deposit/reference/derive.ts';

const FORBIDDEN_REFERENCE_IMPORT_RE =
  /(?:from\s+['"]|import\s*\(\s*['"])(@zkpay\/|viem|@solana\/|@mysten\/|tronweb|ethers)/;

export interface DepositVectorFailure {
  readonly file: string;
  readonly pointer: string;
  readonly message: string;
}

function resolvePaths(): { repoRoot: string; depositDir: string; schemaPath: string } {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  const depositDir = path.join(repoRoot, 'vectors', 'deposit');
  const schemaPath = path.join(depositDir, 'schema.json');
  return { repoRoot, depositDir, schemaPath };
}

export function checkReferenceIsolation(depositDir: string): DepositVectorFailure[] {
  const refDir = path.join(depositDir, 'reference');
  const failures: DepositVectorFailure[] = [];
  if (!fs.existsSync(refDir)) {
    return [{ file: refDir, pointer: '/', message: 'missing vectors/deposit/reference directory' }];
  }
  for (const entry of fs.readdirSync(refDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    const abs = path.join(refDir, entry.name);
    const src = fs.readFileSync(abs, 'utf8');
    const match = FORBIDDEN_REFERENCE_IMPORT_RE.exec(src);
    if (match !== null) {
      failures.push({
        file: abs,
        pointer: '/imports',
        message: `forbidden dependency in reference derivation: "${match[1] ?? match[0]}"`,
      });
    }
  }
  return failures;
}

function listVectorFiles(depositDir: string): string[] {
  const files: string[] = [];
  for (const dirEntry of fs.readdirSync(depositDir, { withFileTypes: true })) {
    if (!dirEntry.isDirectory() || dirEntry.name === 'reference') continue;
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
  readonly implementation?: string | null;
  readonly deployments: readonly { readonly caip2: string; readonly anchor: string }[];
}

function readScheme(repoRoot: string, scheme: string): SchemeSummary | undefined {
  const file = path.join(repoRoot, 'schemes', `${scheme.replace('/', '-')}.json`);
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as SchemeSummary;
}

function loadEip155ImplementationHex(repoRoot: string): string {
  const implementation = readScheme(repoRoot, 'eip155/1')?.implementation;
  if (typeof implementation === 'string' && /^0x[0-9a-fA-F]{40}$/.test(implementation)) {
    return strip0x(implementation).toLowerCase();
  }
  return '6c21da1e9a0c4e6d13e044b54e54436ebf7c276e';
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
  const defaults = resolvePaths();
  const repoRoot = options?.repoRoot ?? defaults.repoRoot;
  const depositDir = options?.depositDir ?? defaults.depositDir;
  const schemaPath = path.join(depositDir, 'schema.json');

  const failures: DepositVectorFailure[] = [...checkReferenceIsolation(depositDir)];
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
    const implHex = loadEip155ImplementationHex(repoRoot);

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
          const extrasImpl =
            typeof c.extras?.['implementation'] === 'string'
              ? strip0x(c.extras['implementation']).toLowerCase()
              : implHex;
          const derived = deriveEip155Deposit(
            decoded.anchor,
            hexToBytes(extrasImpl),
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
        }
      }
    }
  }

  return { checkedFiles: files, failures };
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === currentFile) {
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
