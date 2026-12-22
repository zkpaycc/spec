import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { validateRecoveryLinks } from '../scripts/check-recovery-links.ts';

const RECOVERY_DIR = path.dirname(fileURLToPath(import.meta.url));

describe('recovery runbook link allowlist (CON-05)', () => {
  it('passes on all committed recovery/*.md pages', () => {
    expect(validateRecoveryLinks(RECOVERY_DIR)).toEqual([]);
  });

  it('rejects a fixture page linking a host outside the allowlist or a zkpay host', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zkpay-recovery-links-'));
    try {
      fs.writeFileSync(
        path.join(tmp, 'bad.md'),
        [
          '# Bad Fixture',
          '[untrusted](https://evil.example/payload)',
          '[zkpay](https://api.zkpay.cc/v2/payments)',
          '[broken](./missing-file.md)',
        ].join('\n'),
      );
      const violations = validateRecoveryLinks(tmp);
      expect(violations.length).toBe(3);
      expect(violations.some((v) => v.reason.includes('evil.example'))).toBe(true);
      expect(violations.some((v) => v.reason.includes('api.zkpay.cc'))).toBe(true);
      expect(violations.some((v) => v.reason.includes('missing-file.md'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
