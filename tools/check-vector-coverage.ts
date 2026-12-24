import { readFileSync } from 'node:fs';
import path from 'node:path';

interface RejectVectorFile {
  readonly cases: readonly { readonly expect: { readonly rule: string } }[];
}

const RULE_ID = /\b(?:P\d+|F-[a-z0-9]+-\d+|T\d+)\b/g;
const REJECT_FILES = ['reject-payload.json', 'reject-family.json', 'reject-text.json'];

export const RULES_WITHOUT_VECTOR: Readonly<Record<string, string>> = {
  P8: 'refined by F-<family>-1, which has vectors',
  P9: 'refined by F-<family>-2, which has vectors',
  P10: 'refined by F-<family>-3, which has vectors',
  P13: 'fires only on a decoder bug, so no input can trigger it',
};

export function checkVectorCoverage(
  specPath: string,
  vectorsDir: string,
  exceptions = RULES_WITHOUT_VECTOR,
): string[] {
  const specRules = new Set(readFileSync(specPath, 'utf8').match(RULE_ID));
  const coveredRules = new Set(
    REJECT_FILES.flatMap((file) => {
      const raw = readFileSync(path.join(vectorsDir, file), 'utf8');
      return (JSON.parse(raw) as RejectVectorFile).cases.map(({ expect }) => expect.rule);
    }),
  );
  const exceptedRules = Object.keys(exceptions);

  return [
    ...[...specRules]
      .filter((rule) => !coveredRules.has(rule) && !exceptedRules.includes(rule))
      .map((rule) => `SPEC.md rule ${rule} has no reject vector`),
    ...[...coveredRules, ...exceptedRules]
      .filter((rule) => !specRules.has(rule))
      .map((rule) => `rule ${rule} is not in SPEC.md`),
    ...exceptedRules
      .filter((rule) => coveredRules.has(rule))
      .map((rule) => `rule ${rule} has a vector and must leave the exceptions`),
  ];
}
