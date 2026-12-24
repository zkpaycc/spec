import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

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
  deployTx: 'deploy_tx',
  deployBlock: 'deploy_block',
  treasury: 'treasury',
} as const;

function readJsonFiles(dir: string): { readonly name: string; readonly content: unknown }[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json') && name !== 'schema.json')
    .sort()
    .flatMap((name) => {
      const content: unknown = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
      return [content].flat().map((entry) => ({ name, content: entry }));
    });
}

function describeValue(value: unknown): string {
  return value === undefined ? 'nothing' : JSON.stringify(value);
}

/** Compares every deployment in `schemes/*.json` with its entry in the registry, both ways. */
export function checkSchemeDeployments(repoRoot: string): SchemeDeploymentMismatch[] {
  const schemesByName = new Map(
    readJsonFiles(path.join(repoRoot, 'schemes')).map(({ name, content }) => {
      const record = content as SchemeRecord;
      return [record.scheme, { file: `schemes/${name}`, record }];
    }),
  );
  const mismatches: SchemeDeploymentMismatch[] = [];
  const deployedInRegistry = new Set<string>();

  const registryDir = path.join('registry', 'data', 'scheme-deployments');
  for (const { name, content } of readJsonFiles(path.join(repoRoot, registryDir))) {
    const entry = content as RegistryDeployment;
    if (entry.status === 'planned') continue;
    deployedInRegistry.add(`${entry.scheme} ${entry.caip2}`);

    const file = path.join(registryDir, name);
    const deployment = schemesByName
      .get(entry.scheme)
      ?.record.deployments.find(({ caip2 }) => caip2 === entry.caip2);
    if (deployment === undefined) {
      const message = `no ${entry.scheme} scheme record has a deployment on ${entry.caip2}`;
      mismatches.push({ file, pointer: '/caip2', message });
      continue;
    }
    for (const [field, schemeField] of Object.entries(SCHEME_FIELD_BY_REGISTRY_FIELD)) {
      if (entry[field] === deployment[schemeField]) continue;
      mismatches.push({
        file,
        pointer: `/${field}`,
        message: `${describeValue(entry[field])} is not the ${schemeField} of the ${entry.scheme} scheme record, ${describeValue(deployment[schemeField])}`,
      });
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
