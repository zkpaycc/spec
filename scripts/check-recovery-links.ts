import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface LinkViolation {
  readonly file: string;
  readonly target: string;
  readonly reason: string;
}

const ALLOWED_EXTERNAL_HOSTS = new Set([
  'github.com',
  'www.npmjs.com',
  'dweb.link',
  'ipfs.io',
  'w3s.link',
  'book.getfoundry.sh',
  'getfoundry.sh',
  'sourcify.dev',
  'repo.sourcify.dev',
  'etherscan.io',
  'sepolia.etherscan.io',
  'basescan.org',
  'sepolia.basescan.org',
  'bscscan.com',
  'testnet.bscscan.com',
  'solana.com',
  'docs.solana.com',
  'explorer.solana.com',
  'solscan.io',
  'docs.sui.io',
  'suiscan.xyz',
  'suivision.xyz',
  'graphql.mainnet.sui.io',
  'graphql.testnet.sui.io',
  'fullnode.mainnet.sui.io',
  'fullnode.testnet.sui.io',
]);

const ALLOWED_GITHUB_PREFIXES = [
  '/zkpaycc/spec',
  '/zkpaycc/contracts',
  '/zkpaycc/ts-sdk',
  '/zkpaycc/web',
];

function slugifyHeading(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~'"]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-');
}

function collectHeadings(markdown: string): Set<string> {
  const headings = new Set<string>();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (m?.[1] !== undefined) {
      headings.add(slugifyHeading(m[1]));
    }
  }
  return headings;
}

function stripFencedCode(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line);
  }
  return out.join('\n');
}

function extractTargets(markdown: string): string[] {
  const body = stripFencedCode(markdown);
  const targets: string[] = [];
  const mdLinkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const m of body.matchAll(mdLinkRe)) {
    if (m[1] !== undefined) targets.push(m[1]);
  }
  const bareUrlRe = /<(https?:\/\/[^>]+)>/g;
  for (const m of body.matchAll(bareUrlRe)) {
    if (m[1] !== undefined) targets.push(m[1]);
  }
  return targets;
}

export function validateRecoveryLinks(recoveryDir: string): LinkViolation[] {
  const violations: LinkViolation[] = [];
  const entries = fs.readdirSync(recoveryDir, { withFileTypes: true });
  const mdFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => path.join(recoveryDir, e.name))
    .sort();

  const headingsCache = new Map<string, Set<string>>();
  function getHeadings(filePath: string): Set<string> {
    let cached = headingsCache.get(filePath);
    if (cached === undefined) {
      cached = collectHeadings(fs.readFileSync(filePath, 'utf8'));
      headingsCache.set(filePath, cached);
    }
    return cached;
  }

  for (const filePath of mdFiles) {
    const content = fs.readFileSync(filePath, 'utf8');
    const targets = extractTargets(content);
    for (const target of targets) {
      if (target.startsWith('http://') || target.startsWith('https://')) {
        let parsed: URL;
        try {
          parsed = new URL(target);
        } catch {
          violations.push({ file: filePath, target, reason: 'malformed URL' });
          continue;
        }
        if (parsed.protocol !== 'https:') {
          violations.push({ file: filePath, target, reason: 'non-HTTPS external link forbidden' });
          continue;
        }
        if (!ALLOWED_EXTERNAL_HOSTS.has(parsed.hostname)) {
          violations.push({
            file: filePath,
            target,
            reason: `host "${parsed.hostname}" is outside the recovery runbook allowlist`,
          });
          continue;
        }
        if (
          parsed.hostname === 'github.com' &&
          !ALLOWED_GITHUB_PREFIXES.some(
            (prefix) => parsed.pathname === prefix || parsed.pathname.startsWith(`${prefix}/`),
          )
        ) {
          violations.push({
            file: filePath,
            target,
            reason: `github.com path "${parsed.pathname}" is outside allowed zkpaycc repos`,
          });
        }
        continue;
      }

      if (target.startsWith('#')) {
        const anchor = target.slice(1);
        if (!getHeadings(filePath).has(anchor)) {
          violations.push({ file: filePath, target, reason: `heading anchor "#${anchor}" not found` });
        }
        continue;
      }

      const [relPathRaw, anchor] = target.split('#');
      const relPath = relPathRaw ?? '';
      const resolved = path.resolve(path.dirname(filePath), relPath);
      if (!fs.existsSync(resolved)) {
        violations.push({ file: filePath, target, reason: `local target does not exist: ${relPath}` });
        continue;
      }
      if (anchor !== undefined && anchor.length > 0 && fs.statSync(resolved).isFile() && resolved.endsWith('.md')) {
        if (!getHeadings(resolved).has(anchor)) {
          violations.push({
            file: filePath,
            target,
            reason: `heading anchor "#${anchor}" not found in ${relPath}`,
          });
        }
      }
    }
  }

  return violations;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dirArg = process.argv[2] ?? path.join(repoRoot, 'recovery');
  const violations = validateRecoveryLinks(path.resolve(dirArg));
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`ERROR ${v.file}: ${v.target} — ${v.reason}`);
    }
    process.exit(1);
  }
  console.log(`OK recovery links validated in ${dirArg}`);
}
