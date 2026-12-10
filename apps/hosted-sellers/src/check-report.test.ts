import { describe, expect, it } from 'vitest';
import { verdictLines, type CheckVerdict } from './check-report.ts';

describe('the local check says when the judges will read only a sample (crow#1115)', () => {
  const pass: CheckVerdict = { verdict: 'pass', result: 'panel', checks: [], steps: [], bytes: 300_000, plaintextSha256: 'sha256:00' };

  it('adds a WARN line, and keeps the PASS verdict', () => {
    const lines = verdictLines({ ...pass, judgesSample: { chars: 300_000, maxChars: 100_000 } });
    expect(lines[0]).toMatch(/^PASS: /);
    expect(lines).toContain('  WARN the judges read at most 100000 characters and this report is 300000: they will see a sample, so the deal escalates instead of being decided');
  });

  it('adds nothing for a report the judges read whole', () => {
    expect(verdictLines(pass).some((l) => l.includes('WARN'))).toBe(false);
  });
});
