import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { deriveSuiRegistryId, hexToBytes, strip0x } from './deposit-vectors/derive.ts';
import { describeValue } from './describe-value.ts';
import { loadRegistryConfig } from './load-registry.ts';

export interface SchemeDeploymentMismatch {
  readonly file: string;
  readonly pointer: string;
  readonly message: string;
}

interface SchemeRecord {
  readonly scheme: string;
  readonly deployments: readonly (Readonly<Record<string, unknown>> & { readonly caip2: string })[];
}

type RegistryDeployment = Readonly<Record<string, unknown>> & {
  readonly caip2: string;
  readonly scheme: string;
  readonly status: string;
};

const SCHEME_FIELD_BY_REGISTRY_FIELD = {
  anchor: 'anchor',
  packageId: 'package_id',
  rootId: 'root_id',
  deployTx: 'deploy_tx',
  deployBlock: 'deploy_block',
  treasury: 'treasury',
} as const;

function readJsonFiles(dir: string): { readonly name: string; readonly content: unknown }[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json') && name !== 'schema.json')
    .sort()
    .map((name) => ({
      name,
      content: JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as unknown,
    }));
}

export function checkSchemeDeployments(repoRoot: string): SchemeDeploymentMismatch[] {
  const schemesByName = new Map(
    readJsonFiles(path.join(repoRoot, 'schemes')).map(({ name, content }) => {
      const record = content as SchemeRecord;
      return [record.scheme, { file: `schemes/${name}`, record }];
    }),
  );
  const mismatches: SchemeDeploymentMismatch[] = [];
  const deployedInRegistry = new Set<string>();

  const configFile = path.join('registry', 'data', 'config.json');
  const { schemeDeployments } = loadRegistryConfig(path.join(repoRoot, 'registry', 'data'));
  for (const { pointer, data } of schemeDeployments) {
    const entry = data as RegistryDeployment;
    if (entry.status === 'planned') continue;
    deployedInRegistry.add(`${entry.scheme} ${entry.caip2}`);

    const deployment = schemesByName
      .get(entry.scheme)
      ?.record.deployments.find(({ caip2 }) => caip2 === entry.caip2);
    if (deployment === undefined) {
      const message = `no ${entry.scheme} scheme record has a deployment on ${entry.caip2}`;
      mismatches.push({ file: configFile, pointer: `${pointer}/caip2`, message });
      continue;
    }
    const isSui = entry.scheme.startsWith('sui/');
    for (const [field, schemeField] of Object.entries(SCHEME_FIELD_BY_REGISTRY_FIELD)) {
      if (isSui && field === 'anchor') continue;
      if (entry[field] === deployment[schemeField]) continue;
      mismatches.push({
        file: configFile,
        pointer: `${pointer}/${field}`,
        message: `${describeValue(entry[field])} is not the ${schemeField} of the ${entry.scheme} scheme record, ${describeValue(deployment[schemeField])}`,
      });
    }
    if (isSui && typeof deployment['root_id'] === 'string' && /^0x[0-9a-f]{64}$/.test(deployment['root_id'])) {
      const reg0 = deriveSuiRegistryId(hexToBytes(strip0x(deployment['root_id'])), 0n).address;
      if (deployment['anchor'] !== reg0) {
        mismatches.push({
          file: configFile,
          pointer: `${pointer}/anchor`,
          message: `scheme ${entry.scheme} anchor ${describeValue(deployment['anchor'])} is not Registry #0 derived from root_id (${reg0})`,
        });
      }
    }
  }

  for (const { file, record } of schemesByName.values()) {
    for (const [i, { caip2 }] of record.deployments.entries()) {
      if (deployedInRegistry.has(`${record.scheme} ${caip2}`)) continue;
      mismatches.push({
        file,
        pointer: `/deployments/${String(i)}`,
        message: `the registry has no deployed ${record.scheme} entry on ${caip2}`,
      });
    }
  }
  return mismatches;
}
