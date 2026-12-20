// @ts-check
import console from 'node:console';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const RULE_ID_PATTERN = /\b(P\d+|F-[a-z0-9]+-\d+|T\d+)\b/g;

export const EXCEPTIONS = Object.freeze({
  P8: 'refined by per-family F-<family>-1 networkRef rules, whose reject-family.json vectors cover P8',
  P9: 'refined by per-family F-<family>-2 anchor rules, whose reject-family.json vectors cover P9',
  P10: 'refined by per-family F-<family>-3 destination rules, whose reject-family.json vectors cover P10',
  P13: 'canonical round-trip backstop that only fires on a decoder bug; covered by ID-02 fuzz testing',
});

const REJECT_FILES = ['reject-payload.json', 'reject-family.json', 'reject-text.json'];

/**
 * @param {string} raw
 * @returns {unknown}
 */
function parseJsonUnknown(raw) {
  return /** @type {unknown} */ (JSON.parse(raw));
}

/**
 * Extracts all unique rule IDs matching `RULE_ID_PATTERN` from `SPEC.md` text.
 * @param {string} specMarkdown
 * @returns {Set<string>}
 */
export function extractSpecRuleIds(specMarkdown) {
  const matches = specMarkdown.match(RULE_ID_PATTERN) ?? [];
  return new Set(matches);
}

/**
 * Collects all `expect.rule` values referenced by the three reject vector files.
 * @param {string} vectorsDir
 * @returns {Set<string>}
 */
export function collectVectorRuleIds(vectorsDir) {
  /** @type {Set<string>} */
  const covered = new Set();
  for (const fileName of REJECT_FILES) {
    const fullPath = path.join(vectorsDir, fileName);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Missing reject vector file: ${fullPath}`);
    }
    const parsed = parseJsonUnknown(fs.readFileSync(fullPath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || !('cases' in parsed)) {
      continue;
    }
    const cases = /** @type {{ cases?: unknown }} */ (parsed).cases;
    if (!Array.isArray(cases)) {
      continue;
    }
    for (const rawItem of /** @type {unknown[]} */ (cases)) {
      const item = /** @type {unknown} */ (rawItem);
      if (typeof item === 'object' && item !== null && 'expect' in item) {
        const exp = /** @type {{ expect?: unknown }} */ (item).expect;
        if (typeof exp === 'object' && exp !== null && 'rule' in exp) {
          const rule = /** @type {{ rule?: unknown }} */ (exp).rule;
          if (typeof rule === 'string') {
            covered.add(rule);
          }
        }
      }
    }
  }
  return covered;
}

/**
 * Validates that every rule ID in `SPEC.md` is covered by a reject vector or an active exception,
 * no reject vector cites an unknown rule ID, and no exception is stale or redundant.
 * @param {{ specPath: string, vectorsDir: string, exceptions?: Record<string, string> }} opts
 * @returns {{ specRules: string[], coveredRules: string[], errors: string[] }}
 */
export function checkVectorCoverage(opts) {
  const exceptions = opts.exceptions ?? EXCEPTIONS;
  const specMarkdown = fs.readFileSync(opts.specPath, 'utf8');
  const specRules = extractSpecRuleIds(specMarkdown);
  const coveredRules = collectVectorRuleIds(opts.vectorsDir);
  /** @type {string[]} */
  const errors = [];

  for (const rule of [...specRules].sort()) {
    const inVectors = coveredRules.has(rule);
    const inExceptions = Object.hasOwn(exceptions, rule);
    if (!inVectors && !inExceptions) {
      errors.push(`SPEC.md rule "${rule}" has no reject vector and is not in EXCEPTIONS`);
    }
  }

  for (const rule of [...coveredRules].sort()) {
    if (!specRules.has(rule)) {
      errors.push(`Reject vector cites unknown rule "${rule}" not present in SPEC.md`);
    }
  }

  for (const [rule, reason] of Object.entries(exceptions)) {
    if (!specRules.has(rule)) {
      errors.push(`EXCEPTIONS entry "${rule}" names a rule no longer present in SPEC.md`);
    } else if (coveredRules.has(rule)) {
      errors.push(
        `EXCEPTIONS entry "${rule}" already has a reject vector (remove stale exception: ${reason})`,
      );
    }
  }

  return {
    specRules: [...specRules].sort(),
    coveredRules: [...coveredRules].sort(),
    errors,
  };
}

function runCli() {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const specPath = path.join(repoRoot, 'id', 'SPEC.md');
  const vectorsDir = path.join(repoRoot, 'vectors', 'format');
  const result = checkVectorCoverage({ specPath, vectorsDir });

  if (result.errors.length > 0) {
    for (const err of result.errors) {
      console.error(`FAIL: ${err}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `OK: all ${String(result.specRules.length)} SPEC.md rules covered (${String(result.coveredRules.length)} reject vectors + ${String(Object.keys(EXCEPTIONS).length)} documented exceptions)`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
const entryArg = process.argv[1];
if (entryArg !== undefined && path.resolve(entryArg) === currentFile) {
  runCli();
}
