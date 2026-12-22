import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eip155Driver } from './deposit-drivers/eip155.ts';
import { solanaDriver } from './deposit-drivers/solana.ts';
import { suiDriver } from './deposit-drivers/sui.ts';
import type { DepositVectorFamilyDriver } from './deposit-drivers/types.ts';
import { validateDepositVectors } from './validate-deposit-vectors.ts';

const DRIVERS = new Map<string, DepositVectorFamilyDriver>([
  [eip155Driver.scheme, eip155Driver],
  [solanaDriver.scheme, solanaDriver],
  [suiDriver.scheme, suiDriver],
]);

function resolveGeneratedFrom(repoRoot: string, contractsDir: string): string {
  const specSha = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  let contractsRef = process.env['DEPOSIT_VECTORS_CONTRACTS_REF'];
  if (contractsRef === undefined || contractsRef.length === 0) {
    contractsRef = execFileSync('git', ['-C', contractsDir, 'rev-parse', '--short=12', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
  }
  return `${specSha}+${contractsRef}`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let scheme: string | undefined;
  let network: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--scheme' && args[i + 1] !== undefined) {
      scheme = args[i + 1];
      i += 1;
    } else if (args[i] === '--network' && args[i + 1] !== undefined) {
      network = args[i + 1];
      i += 1;
    }
  }
  if (scheme === undefined || network === undefined) {
    throw new Error('Usage: pnpm gen:deposit -- --scheme <eip155/1|solana/1|sui/1> --network <caip2>');
  }

  const driver = DRIVERS.get(scheme);
  if (driver === undefined) {
    throw new Error(`No deposit-vector driver registered for scheme "${scheme}"`);
  }

  const rpcJson = process.env['DEPOSIT_VECTORS_RPC_URLS'];
  if (rpcJson === undefined || rpcJson.length === 0) {
    throw new Error('Missing DEPOSIT_VECTORS_RPC_URLS JSON map in environment');
  }
  const rpcMap = JSON.parse(rpcJson) as Record<string, string>;
  const rpcUrl = rpcMap[network];
  if (typeof rpcUrl !== 'string' || rpcUrl.length === 0) {
    throw new Error(`DEPOSIT_VECTORS_RPC_URLS missing entry for "${network}"`);
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  const contractsDir = path.resolve(repoRoot, '..', 'contracts');
  const generatedFrom = resolveGeneratedFrom(repoRoot, contractsDir);

  console.log(`Generating deposit vectors for ${scheme} on ${network} (${generatedFrom})...`);
  const file = await driver.generateNetworkFile({
    scheme,
    network,
    rpcUrl,
    generatedFrom,
    repoRoot,
    contractsDir,
  });

  const outDir = path.join(repoRoot, 'vectors', 'deposit', scheme.replace('/', '-'));
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${network.replace(/:/g, '_')}.json`);
  fs.writeFileSync(outPath, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${path.relative(repoRoot, outPath)} (${String(file.cases.length)} cases)`);

  const check = validateDepositVectors({ repoRoot });
  if (check.failures.length > 0) {
    for (const f of check.failures) {
      console.error(`VALIDATION ERROR ${f.file} (${f.pointer}): ${f.message}`);
    }
    process.exit(1);
  }
  console.log('Schema & reference validation passed.');
}

void main();
