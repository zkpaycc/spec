#!/usr/bin/env node
/**
 * Validates id/families.csv and id/terms.csv format, range bounds, and
 * append-only immutability against the git baseline.
 *
 * Plain Node 26 with zero external dependencies (D-153, ID-01).
 */

import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const FAMILIES_HEADER = 'code,name,status,network_ref';
const TERMS_HEADER = 'tag,name,range,value';

const VALID_FAMILY_STATUSES = new Set([
  'launch',
  'later',
  'experimental',
  'reserved',
  'escape',
]);

const VALID_TERM_RANGES = new Set([
  'reserved',
  'core',
  'optional',
  'must-understand',
]);

const FAMILY_NAME_RE = /^[a-z][a-z0-9-]*$/;
const TERM_NAME_RE = /^[a-z][a-z0-9_]*$/;
const LOWER_HEX_2_RE = /^0x[0-9a-f]{2}$/;
const LOWER_HEX_4_RE = /^0x[0-9a-f]{4}$/;
const UINT_RANGE_RE = /^uint:([1-9][0-9]*)-([1-9][0-9]*)$/;
const BYTES_RE = /^bytes:([1-9][0-9]*)$/;
const ASCII_RANGE_RE = /^ascii:([1-9][0-9]*)-([1-9][0-9]*)$/;
const FORBIDDEN_FIELD_CHARS_RE = /["\s,]/;

/**
 * @typedef {{ line: number, message: string }} RegistryError
 * @typedef {{ code: string, codeNum: number, name: string, status: string, networkRef: string, line: number }} FamilyRow
 * @typedef {{ tag: string, tagNum: number, name: string, range: string, value: string, line: number }} TermRow
 */

/**
 * @param {string} raw
 * @param {string} expectedHeader
 * @param {string} fileLabel
 * @returns {{ rows: Array<{ line: number, cols: string[] }>, errors: RegistryError[] }}
 */
function parseStrictCsv(raw, expectedHeader, fileLabel) {
  /** @type {RegistryError[]} */
  const errors = [];
  /** @type {Array<{ line: number, cols: string[] }>} */
  const rows = [];

  if (raw.length === 0) {
    errors.push({ line: 1, message: `${fileLabel}: file is empty` });
    return { rows, errors };
  }

  if (raw.includes('\r')) {
    errors.push({
      line: 1,
      message: `${fileLabel}: CRLF or CR line endings are forbidden (must be LF)`,
    });
  }

  if (!raw.endsWith('\n')) {
    errors.push({
      line: raw.split('\n').length,
      message: `${fileLabel}: file must end with a single LF newline`,
    });
  }

  const lines = raw.endsWith('\n') ? raw.slice(0, -1).split('\n') : raw.split('\n');
  if (lines[0] !== expectedHeader) {
    errors.push({
      line: 1,
      message: `${fileLabel}: expected header "${expectedHeader}", got "${lines[0] ?? ''}"`,
    });
    return { rows, errors };
  }

  for (let i = 1; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i] ?? '';
    if (line.length === 0) {
      errors.push({ line: lineNo, message: `${fileLabel}: blank line is forbidden` });
      continue;
    }
    const cols = line.split(',');
    if (cols.length !== 4) {
      errors.push({
        line: lineNo,
        message: `${fileLabel}: expected 4 columns, got ${String(cols.length)}`,
      });
      continue;
    }
    let badField = false;
    for (let c = 0; c < cols.length; c += 1) {
      const col = cols[c] ?? '';
      if (col.length === 0) {
        errors.push({
          line: lineNo,
          message: `${fileLabel}: column ${String(c + 1)} is empty`,
        });
        badField = true;
      } else if (FORBIDDEN_FIELD_CHARS_RE.test(col)) {
        errors.push({
          line: lineNo,
          message: `${fileLabel}: column ${String(c + 1)} ("${col}") contains quotes, whitespace, or comma`,
        });
        badField = true;
      }
    }
    if (!badField) {
      rows.push({ line: lineNo, cols });
    }
  }

  return { rows, errors };
}

/**
 * @param {string} spec
 * @param {RegExp} pattern
 * @returns {boolean}
 */
function isValidRangeSpec(spec, pattern) {
  const m = pattern.exec(spec);
  if (m === null) {
    return false;
  }
  const low = Number(m[1]);
  const high = Number(m[2]);
  return Number.isInteger(low) && Number.isInteger(high) && low >= 1 && low <= high && high <= 65535;
}

/**
 * @param {string} networkRef
 * @returns {boolean}
 */
function isValidNetworkRefSpec(networkRef) {
  if (networkRef === 'int32' || networkRef === 'draft' || networkRef === 'none') {
    return true;
  }
  if (isValidRangeSpec(networkRef, UINT_RANGE_RE)) {
    return true;
  }
  if (isValidRangeSpec(networkRef, ASCII_RANGE_RE)) {
    return true;
  }
  const bytesMatch = BYTES_RE.exec(networkRef);
  if (bytesMatch !== null) {
    const n = Number(bytesMatch[1]);
    return Number.isInteger(n) && n >= 1 && n <= 65535;
  }
  return false;
}

/**
 * @param {string} value
 * @returns {boolean}
 */
function isValidTermValueSpec(value) {
  if (value === 'family' || value === 'bytes' || value === 'utf8' || value === 'none') {
    return true;
  }
  return isValidRangeSpec(value, UINT_RANGE_RE);
}

/**
 * @param {string} raw
 * @param {string} [fileLabel]
 * @returns {{ rows: FamilyRow[], errors: RegistryError[] }}
 */
export function parseFamiliesCsv(raw, fileLabel = 'id/families.csv') {
  const parsed = parseStrictCsv(raw, FAMILIES_HEADER, fileLabel);
  /** @type {RegistryError[]} */
  const errors = [...parsed.errors];
  /** @type {FamilyRow[]} */
  const rows = [];

  let prevCode = -1;

  for (const entry of parsed.rows) {
    const code = entry.cols[0] ?? '';
    const name = entry.cols[1] ?? '';
    const status = entry.cols[2] ?? '';
    const networkRef = entry.cols[3] ?? '';
    const line = entry.line;

    let codeNum = -1;
    if (LOWER_HEX_2_RE.test(code)) {
      codeNum = Number.parseInt(code.slice(2), 16);
    } else if (LOWER_HEX_4_RE.test(code)) {
      codeNum = Number.parseInt(code.slice(2), 16);
      if (codeNum < 0x0100) {
        errors.push({
          line,
          message: `${fileLabel}: escaped family code "${code}" must be >= 0x0100 (codes below 0x0100 use two hex digits)`,
        });
      }
    } else {
      errors.push({
        line,
        message: `${fileLabel}: invalid family code "${code}" (must be lowercase 0xXX or 0xXXXX for >= 0x0100)`,
      });
    }

    if (codeNum >= 0) {
      if (codeNum <= prevCode) {
        errors.push({
          line,
          message: `${fileLabel}: code "${code}" is out of strictly ascending order or duplicated`,
        });
      }
      prevCode = codeNum;
    }

    if (!VALID_FAMILY_STATUSES.has(status)) {
      errors.push({
        line,
        message: `${fileLabel}: invalid status "${status}"`,
      });
    }

    if (!isValidNetworkRefSpec(networkRef)) {
      errors.push({
        line,
        message: `${fileLabel}: invalid network_ref "${networkRef}"`,
      });
    }

    if (codeNum === 0x00) {
      if (name !== '-' || status !== 'reserved' || networkRef !== 'none') {
        errors.push({
          line,
          message: `${fileLabel}: row 0x00 must be "0x00,-,reserved,none"`,
        });
      }
    } else if (codeNum === 0xff) {
      if (name !== 'escape' || status !== 'escape' || networkRef !== 'none') {
        errors.push({
          line,
          message: `${fileLabel}: row 0xff must be "0xff,escape,escape,none"`,
        });
      }
    } else if (codeNum > 0) {
      if (!FAMILY_NAME_RE.test(name)) {
        errors.push({
          line,
          message: `${fileLabel}: invalid family name "${name}"`,
        });
      }
      if (status === 'escape') {
        errors.push({
          line,
          message: `${fileLabel}: status "escape" is only valid for code 0xff`,
        });
      }
      if (status === 'reserved' && networkRef !== 'none') {
        errors.push({
          line,
          message: `${fileLabel}: reserved family "${code}" must have network_ref "none"`,
        });
      }
      if (status === 'launch' && (networkRef === 'draft' || networkRef === 'none')) {
        errors.push({
          line,
          message: `${fileLabel}: launch family "${code}" must declare a concrete network_ref`,
        });
      }
    }

    if (codeNum >= 0) {
      rows.push({ code, codeNum, name, status, networkRef, line });
    }
  }

  return { rows, errors };
}

/**
 * @param {string} raw
 * @param {string} [fileLabel]
 * @returns {{ rows: TermRow[], errors: RegistryError[] }}
 */
export function parseTermsCsv(raw, fileLabel = 'id/terms.csv') {
  const parsed = parseStrictCsv(raw, TERMS_HEADER, fileLabel);
  /** @type {RegistryError[]} */
  const errors = [...parsed.errors];
  /** @type {TermRow[]} */
  const rows = [];

  let prevTag = -1;

  for (const entry of parsed.rows) {
    const tag = entry.cols[0] ?? '';
    const name = entry.cols[1] ?? '';
    const range = entry.cols[2] ?? '';
    const value = entry.cols[3] ?? '';
    const line = entry.line;

    let tagNum = -1;
    if (LOWER_HEX_2_RE.test(tag)) {
      tagNum = Number.parseInt(tag.slice(2), 16);
    } else {
      errors.push({
        line,
        message: `${fileLabel}: invalid term tag "${tag}" (must be lowercase 0xXX)`,
      });
    }

    if (tagNum >= 0) {
      if (tagNum <= prevTag) {
        errors.push({
          line,
          message: `${fileLabel}: tag "${tag}" is out of strictly ascending order or duplicated`,
        });
      }
      prevTag = tagNum;
    }

    if (!VALID_TERM_RANGES.has(range)) {
      errors.push({
        line,
        message: `${fileLabel}: invalid range "${range}"`,
      });
    }

    if (!isValidTermValueSpec(value)) {
      errors.push({
        line,
        message: `${fileLabel}: invalid value "${value}"`,
      });
    }

    if (tagNum === 0x00) {
      if (name !== '-' || range !== 'reserved' || value !== 'none') {
        errors.push({
          line,
          message: `${fileLabel}: row 0x00 must be "0x00,-,reserved,none"`,
        });
      }
    } else if (tagNum > 0) {
      if (!TERM_NAME_RE.test(name)) {
        errors.push({
          line,
          message: `${fileLabel}: invalid term name "${name}"`,
        });
      }
      if (value === 'none') {
        errors.push({
          line,
          message: `${fileLabel}: value "none" is only valid for reserved tag 0x00`,
        });
      }

      if (range === 'reserved') {
        errors.push({
          line,
          message: `${fileLabel}: tag "${tag}" cannot have range "reserved" (only 0x00)`,
        });
      } else if (range === 'core' && (tagNum < 0x01 || tagNum > 0x03)) {
        errors.push({
          line,
          message: `${fileLabel}: tag "${tag}" is outside range "core" (0x01..0x03, closed)`,
        });
      } else if (range === 'optional' && (tagNum < 0x04 || tagNum > 0x7f)) {
        errors.push({
          line,
          message: `${fileLabel}: tag "${tag}" is outside range "optional" (0x04..0x7f)`,
        });
      } else if (range === 'must-understand' && (tagNum < 0x80 || tagNum > 0xff)) {
        errors.push({
          line,
          message: `${fileLabel}: tag "${tag}" is outside range "must-understand" (0x80..0xff)`,
        });
      }
    }

    if (tagNum >= 0) {
      rows.push({ tag, tagNum, name, range, value, line });
    }
  }

  return { rows, errors };
}

/**
 * @param {FamilyRow[]} baseRows
 * @param {FamilyRow[]} headRows
 * @param {string} [fileLabel]
 * @returns {RegistryError[]}
 */
export function checkFamiliesAppendOnly(baseRows, headRows, fileLabel = 'id/families.csv') {
  /** @type {RegistryError[]} */
  const errors = [];
  /** @type {Map<string, FamilyRow>} */
  const headByCode = new Map(headRows.map((row) => [row.code, row]));

  for (const base of baseRows) {
    const head = headByCode.get(base.code);
    if (head === undefined) {
      errors.push({
        line: base.line,
        message: `${fileLabel}: removed existing family row "${base.code}" (${base.name})`,
      });
      continue;
    }

    if (base.codeNum === 0x00 || base.codeNum === 0xff) {
      if (
        head.name !== base.name ||
        head.status !== base.status ||
        head.networkRef !== base.networkRef
      ) {
        errors.push({
          line: head.line,
          message: `${fileLabel}: sentinel row "${base.code}" must never change`,
        });
      }
      continue;
    }

    if (head.name !== base.name) {
      errors.push({
        line: head.line,
        message: `${fileLabel}: family "${base.code}" name changed from "${base.name}" to "${head.name}"`,
      });
    }

    if (head.networkRef !== base.networkRef) {
      const canFinalize = base.networkRef === 'draft' || base.networkRef === 'none';
      if (!canFinalize) {
        errors.push({
          line: head.line,
          message: `${fileLabel}: family "${base.code}" network_ref changed from "${base.networkRef}" to "${head.networkRef}" (only draft or none may be updated)`,
        });
      }
    }
  }

  return errors;
}

/**
 * @param {TermRow[]} baseRows
 * @param {TermRow[]} headRows
 * @param {string} [fileLabel]
 * @returns {RegistryError[]}
 */
export function checkTermsAppendOnly(baseRows, headRows, fileLabel = 'id/terms.csv') {
  /** @type {RegistryError[]} */
  const errors = [];
  /** @type {Map<string, TermRow>} */
  const headByTag = new Map(headRows.map((row) => [row.tag, row]));

  for (const base of baseRows) {
    const head = headByTag.get(base.tag);
    if (head === undefined) {
      errors.push({
        line: base.line,
        message: `${fileLabel}: removed existing term row "${base.tag}" (${base.name})`,
      });
      continue;
    }

    if (head.name !== base.name) {
      errors.push({
        line: head.line,
        message: `${fileLabel}: term "${base.tag}" name changed from "${base.name}" to "${head.name}"`,
      });
    }
    if (head.range !== base.range) {
      errors.push({
        line: head.line,
        message: `${fileLabel}: term "${base.tag}" range changed from "${base.range}" to "${head.range}"`,
      });
    }
    if (head.value !== base.value) {
      errors.push({
        line: head.line,
        message: `${fileLabel}: term "${base.tag}" value changed from "${base.value}" to "${head.value}"`,
      });
    }
  }

  return errors;
}

/**
 * @param {string} repoRoot
 * @param {string[]} args
 * @returns {string | null}
 */
function tryGit(repoRoot, args) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * @param {string} repoRoot
 * @param {string} ref
 * @param {string} relPath
 * @returns {string | null}
 */
function readFileAtGitRef(repoRoot, ref, relPath) {
  try {
    return execFileSync('git', ['show', `${ref}:${relPath}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

/**
 * Resolves the baseline git revision per ID-01:
 * - On PRs: merge-base of origin/<baseRef> (default origin/main) and HEAD.
 * - On push to main: HEAD^.
 * - Locally without explicit --base-ref: merge-base origin/main HEAD (or HEAD^ if on main).
 *
 * @param {string} repoRoot
 * @param {{ baseRef?: string | undefined, env?: NodeJS.ProcessEnv | undefined }} [options]
 * @returns {string | null}
 */
export function resolveBaselineCommit(repoRoot, options = {}) {
  const env = options.env ?? process.env;
  if (options.baseRef !== undefined && options.baseRef.length > 0) {
    return tryGit(repoRoot, ['rev-parse', '--verify', options.baseRef]);
  }

  const eventName = env.GITHUB_EVENT_NAME ?? '';
  if (eventName === 'pull_request') {
    const targetRef =
      env.GITHUB_BASE_REF !== undefined && env.GITHUB_BASE_REF.length > 0
        ? `origin/${env.GITHUB_BASE_REF}`
        : 'origin/main';
    return (
      tryGit(repoRoot, ['merge-base', targetRef, 'HEAD']) ??
      tryGit(repoRoot, ['merge-base', 'origin/main', 'HEAD'])
    );
  }

  if (eventName === 'push') {
    return tryGit(repoRoot, ['rev-parse', '--verify', 'HEAD^']);
  }

  const head = tryGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
  const mergeBase = tryGit(repoRoot, ['merge-base', 'origin/main', 'HEAD']);
  if (mergeBase !== null && mergeBase !== head) {
    return mergeBase;
  }
  return tryGit(repoRoot, ['rev-parse', '--verify', 'HEAD^']);
}

/**
 * @param {{ repoRoot?: string | undefined, baseRef?: string | undefined, skipGit?: boolean | undefined, env?: NodeJS.ProcessEnv | undefined }} [options]
 * @returns {{ ok: boolean, baseline: string | null, errors: RegistryError[] }}
 */
export function validateRegistries(options = {}) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const repoRoot = options.repoRoot ?? defaultRoot;
  const familiesRel = 'id/families.csv';
  const termsRel = 'id/terms.csv';
  const familiesPath = path.join(repoRoot, familiesRel);
  const termsPath = path.join(repoRoot, termsRel);

  /** @type {RegistryError[]} */
  const errors = [];

  if (!existsSync(familiesPath)) {
    errors.push({ line: 1, message: `${familiesRel}: file missing` });
  }
  if (!existsSync(termsPath)) {
    errors.push({ line: 1, message: `${termsRel}: file missing` });
  }
  if (errors.length > 0) {
    return { ok: false, baseline: null, errors };
  }

  const familiesHead = parseFamiliesCsv(readFileSync(familiesPath, 'utf8'), familiesRel);
  const termsHead = parseTermsCsv(readFileSync(termsPath, 'utf8'), termsRel);
  errors.push(...familiesHead.errors, ...termsHead.errors);

  if (options.skipGit === true) {
    return { ok: errors.length === 0, baseline: null, errors };
  }

  const baseline = resolveBaselineCommit(repoRoot, {
    baseRef: options.baseRef,
    env: options.env,
  });

  if (baseline !== null) {
    const baseFamiliesRaw = readFileAtGitRef(repoRoot, baseline, familiesRel);
    if (baseFamiliesRaw !== null) {
      const baseFamilies = parseFamiliesCsv(
        baseFamiliesRaw,
        `${baseline.slice(0, 7)}:${familiesRel}`,
      );
      if (baseFamilies.errors.length > 0) {
        errors.push(...baseFamilies.errors);
      } else if (familiesHead.errors.length === 0) {
        errors.push(...checkFamiliesAppendOnly(baseFamilies.rows, familiesHead.rows, familiesRel));
      }
    }

    const baseTermsRaw = readFileAtGitRef(repoRoot, baseline, termsRel);
    if (baseTermsRaw !== null) {
      const baseTerms = parseTermsCsv(baseTermsRaw, `${baseline.slice(0, 7)}:${termsRel}`);
      if (baseTerms.errors.length > 0) {
        errors.push(...baseTerms.errors);
      } else if (termsHead.errors.length === 0) {
        errors.push(...checkTermsAppendOnly(baseTerms.rows, termsHead.rows, termsRel));
      }
    }
  }

  return { ok: errors.length === 0, baseline, errors };
}

/**
 * @param {string[]} argv
 * @returns {{ repoRoot: string | undefined, baseRef: string | undefined, skipGit: boolean }}
 */
function parseCliArgs(argv) {
  /** @type {string | undefined} */
  let repoRoot;
  /** @type {string | undefined} */
  let baseRef;
  let skipGit = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo-root') {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('--repo-root requires a path');
      }
      repoRoot = path.resolve(next);
      i += 1;
    } else if (arg === '--base-ref') {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error('--base-ref requires a git ref');
      }
      baseRef = next;
      i += 1;
    } else if (arg === '--no-git') {
      skipGit = true;
    } else {
      throw new Error(`unknown argument: ${arg ?? ''}`);
    }
  }

  return { repoRoot, baseRef, skipGit };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = validateRegistries(cli);
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`line ${String(err.line)}: ${err.message}`);
    }
    process.exit(1);
  }
  const baseNote =
    result.baseline !== null ? ` (checked append-only against ${result.baseline.slice(0, 7)})` : '';
  console.log(`check-registries: id/families.csv and id/terms.csv valid${baseNote}`);
}
