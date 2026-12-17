import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CASES } from './faults.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const BOUNDARIES: Array<{ name: string; cases: RegExp; notHere: string }> = [
  { name: 'Same request replayed or concurrent, restart mid-write', cases: /^(lost-reply\.(buyer|seller)|kill\.(buyer|seller)|crash\.buyer)/, notHere: 'two concurrent resumes; a changed body under the same key (apps/operator/src/idempotency.test.ts covers the 409)' },
  { name: 'Wrong amount, token, chain, payee, judge, terms or file', cases: /^(refuse\.|wrong-file\.|fee\.)/, notHere: 'a wrong token, chain, payee, judge or changed terms after the quote (examples/audit-deal.ts shown-mismatch, examples/take.test.ts and the buyer-signer tests cover the refusals)' },
  { name: 'Late or missing work, reject, unavailable judge, stale RPC or replaced block', cases: /^(chain\.|rpc\.|wrong-file\.)/, notHere: 'an unavailable judge, a stalled relay, a direct submission and a replaced block (packages/settlement/evm/rewritten-blocks.test.ts covers the last)' },
  { name: 'Worker restart, lost keys, corrupted snapshot, deleted terms or restored cursor', cases: /^(restart\.|restore\.)/, notHere: 'a corrupted snapshot and deleted terms (apps/demo-cloud/src/restore.anvil.test.ts)' },
  { name: 'Rejected or inconclusive verdict, changed bytes, missing judge, quota, timeout and expiry', cases: /^(verdict\.|quota\.|lost-reply\.verdict|kill\.verdict|restart\.operators\.verdict|restore\.world\.verdict)/, notHere: 'an inconclusive verdict, a timeout and terms past their hours' },
  { name: 'Shared service outage, stalled chain reader or unsafe rollback', cases: /^(restart\.operators\.down|rpc\.pruned|rpc\.narrow)/, notHere: 'refusing new orders during an outage, and a rollback of the Worker code' },
];

const short = (s: unknown, n = 80) => String(s ?? '').replace(/\|/g, '/').slice(0, n);

export function matrix(dir: string): string {
  const results = new Map<string, J>();
  if (existsSync(dir)) {
    for (const f of readdirSync(dir).filter((x) => /^report-fault/.test(x))) for (const r of (JSON.parse(readFileSync(join(dir, f), 'utf8')) as J).results ?? []) results.set(r.name, r);
  }
  const known = (JSON.parse(readFileSync(new URL('./expected.json', import.meta.url), 'utf8')) as J).failures as J[];
  const out: string[] = [];
  for (const b of BOUNDARIES) {
    out.push(`\n### ${b.name}\n`, '| Case | Result | Fault | Expected | Got | Ledger (base units) | File SHA-256 | Decision | Timestamps | Receipt | Ticket |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const k of CASES.filter((c) => b.cases.test(c.name))) {
      const r = results.get(k.name);
      const e = r?.run?.evidence ?? {};
      const l = e.ledger?.fromEvents;
      const ledger = l ? `debit ${l.buyerDebit}, hold ${l.hold}, seller ${l.sellerCredit}, refund ${l.refund}, judge ${l.judgeFee}, op fee ${l.operatorFee}, gas ${l.gasWei} wei; seller balance +${e.ledger.balanceDeltas?.seller}` : e.ledger ? `chain logs ${e.ledger.logsOnChain ?? e.rulesLogs ?? 0}` : '';
      const file = e.file ? `${short(e.file.savedSha256 ?? e.file.judgedSha256, 12)} (known ${short(e.file.expectedSha256, 12)})` : '';
      const decision = e.decision ? short(e.decision.recordHash ?? e.decision.verdictFile, 18) : '';
      const times = e.timestamps ? `${short(e.timestamps.started, 19)} to ${short(e.timestamps.ended, 19)}` : '';
      const receipt = e.receipt ? `${short(e.receipt.sha256, 12)}: ${e.receipt.checks ? `${e.receipt.checks.passed} checks passed, ${e.receipt.checks.failed.length} failed` : `${e.receipt.outcome} attempt ${e.receipt.attempt}`}` : 'none';
      const t = known.find((f) => f.case === k.name);
      out.push(`| \`${k.name}\` | ${r ? (r.ok ? 'PASS' : 'HOLD') : 'not run'} | ${short(k.what, 90)} | ${short(k.expected, 70)} | ${short(r?.got, 110)} | ${ledger} | ${file} | ${decision} | ${times} | ${receipt} | ${t?.ticket ?? ''} |`);
    }
    out.push(`\nNot covered here, so HOLD until a test covers it: ${b.notHere}.`);
  }
  return out.join('\n');
}
