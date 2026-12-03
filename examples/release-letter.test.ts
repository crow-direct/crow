import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkBundle } from './evidence.ts';
import { ATTESTS, checkLetter, FORMAT, letterPage, main, makeLetter, ownerReceiptPage, type Letter } from './release-letter.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const here = (f: string) => new URL(`../fixtures/evidence/${f}`, import.meta.url);
const bundleOf = (name: string): J => JSON.parse(gunzipSync(readFileSync(here(`${name}.json.gz`))).toString('utf8'));
const receiptOf = (name: string): J => JSON.parse(readFileSync(here(`${name}.receipt.json`), 'utf8'));
const PASS = 'released-0xed98a652';
const FAIL = 'refunded-0xe0ab04ca';
const BEFORE_SEALED_NOTES = 'released-0x341562cc';
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const quiet = () => {
  const said: string[] = [];
  return { said, io: { out: (s: string) => said.push(s), err: (s: string) => said.push(s) } };
};

beforeAll(() => {
  vi.stubGlobal('fetch', () => {
    throw new Error('the letter made a network call');
  });
});
afterAll(() => vi.unstubAllGlobals());

let pass: Letter;
let fail: Letter;
beforeAll(async () => {
  pass = await makeLetter(bundleOf(PASS), { orderPlacedBy: 'agent', invoice: 'INV-TEST-0001' });
  fail = await makeLetter(bundleOf(FAIL), { orderPlacedBy: 'person' });
});

function leaves(x: J, path: (string | number)[] = []): (string | number)[][] {
  if (x === null || typeof x !== 'object') return [path];
  const keys = Array.isArray(x) ? x.map((_, i) => i) : Object.keys(x);
  return keys.length ? keys.flatMap((k) => leaves(x[k], [...path, k])) : [path];
}
function changed(v: J): J {
  if (typeof v === 'boolean') return !v;
  if (typeof v === 'number') return v + 1;
  if (v === null) return 'x';
  const s = String(v);
  return /^0x[0-9a-f]+$/.test(s) && s.length > 2 ? `${s.slice(0, -1)}${s.endsWith('0') ? '1' : '0'}` : `${s}x`;
}
function setAt(o: J, path: (string | number)[], v: J) {
  let x = o;
  for (const k of path.slice(0, -1)) x = x[k];
  x[path.at(-1)!] = v;
}
const getAt = (o: J, path: (string | number)[]) => path.reduce((x, k) => x[k], o);
async function refused(letter: J, receipt?: J): Promise<string> {
  try {
    await checkLetter(letter, receipt !== undefined ? { receipt } : {});
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error('the check accepted a changed letter');
}

describe('the letter on two Sepolia deals', () => {
  it('a pass: states the verdict from the signed decision, attests no payment, and checks offline and with the chain read', async () => {
    expect(pass.format).toBe(FORMAT);
    expect(pass.verdict).toBe('pass');
    expect(pass.attests).toBe(ATTESTS);
    expect(pass.facts).toMatchObject({
      commitmentId: '0xed98a65280fc93bb084f2d177be81b5a6e01e81682d91697849346216a963714',
      outcome: 'accept',
      role: 'primary',
      chainId: 11155111,
      checks: [{ id: 'cols', required: true, passed: true }, { id: 'rows', required: true, passed: true }, { id: 'uniq', required: true, passed: true }],
      price: { amount: '25000000', shown: '25.00 tUSDC' },
      settled: 'settlement.released',
    });
    expect(pass.stated).toEqual({ orderPlacedBy: 'agent', invoice: 'INV-TEST-0001' });
    await expect(checkLetter(clone(pass))).resolves.toBeTruthy();
    const { lines } = await checkLetter(clone(pass), { receipt: receiptOf(PASS) });
    expect(lines[0]).toMatch(/^PASSED .* the chain read you gave/);
    const page = letterPage(pass);
    expect(page.split('\n')[0]).toBe('# Release letter: the delivery passed');
    expect(page).toContain(`**${ATTESTS}**`);
    expect(page).toContain('The order was placed by an agent.');
  });

  it('a fail: a verdict letter, the failed check by name, and the price back to the buyer', async () => {
    expect(fail.verdict).toBe('fail');
    expect(fail.facts.checks.find((c) => c.id === 'rows')).toEqual({ id: 'rows', required: true, passed: false });
    expect(fail.facts.settled).toBe('settlement.refunded');
    expect(letterPage(fail).split('\n')[0]).toBe('# Verdict letter: the delivery failed');
    expect(ownerReceiptPage(fail)).toContain('| rows | yes | failed |');
    expect(ownerReceiptPage(fail)).toContain('- required deterministic check failed: rows');
    await expect(checkLetter(clone(fail), { receipt: receiptOf(FAIL) })).resolves.toBeTruthy();
  });

  it('carries no work: the ciphertext is left out, no check detail, the notes stay sealed', async () => {
    const original = bundleOf(PASS);
    expect(pass.record.ciphertext).toBe('0x');
    const text = [JSON.stringify(pass), letterPage(pass), ownerReceiptPage(pass), JSON.stringify(fail), letterPage(fail), ownerReceiptPage(fail)].join('\n');
    expect(text).not.toContain(original.ciphertext.slice(2, 66));
    expect(text).not.toContain(bundleOf(FAIL).ciphertext.slice(2, 66));
    expect(text).not.toMatch(/"detail"|"evidence"|"rationale"|example\.com/);
    expect(pass.record.judgment.notes.hash).toBe(pass.facts.notesHash);
  });

  it('refuses a record from before sealed notes, whose public body quotes check details', async () => {
    await expect(makeLetter(bundleOf(BEFORE_SEALED_NOTES), { orderPlacedBy: 'agent' })).rejects.toThrow(/check's detail/);
  });
});

describe('a changed letter fails the check', () => {
  it('every fact, one leaf at a time', async () => {
    for (const path of leaves(pass.facts)) {
      const l: J = clone(pass);
      setAt(l.facts, path, changed(getAt(l.facts, path)));
      expect(await refused(l), path.join('.')).toMatch(/facts differ|differ from its signed record/);
    }
  });

  it('a fact added or removed, the verdict, the attestation, the format and an extra field', async () => {
    const add: J = clone(pass);
    add.facts.paid = true;
    expect(await refused(add)).toMatch(/facts differ.*paid/);
    const drop: J = clone(pass);
    delete drop.facts.notesHash;
    expect(await refused(drop)).toMatch(/notesHash/);
    expect(await refused({ ...clone(pass), verdict: 'fail' })).toMatch(/the signed decision is a pass/);
    expect(await refused({ ...clone(fail), verdict: 'pass' })).toMatch(/the signed decision is a fail/);
    expect(await refused({ ...clone(pass), attests: `${ATTESTS} The invoice was paid.` })).toMatch(/attestation/);
    expect(await refused({ ...clone(pass), format: 'crow-release-letter/2' })).toMatch(/not a crow-release-letter/);
    expect(await refused({ ...clone(pass), paid: true })).toMatch(/exactly its fields/);
  });

  it("another deal's record under this letter's facts", async () => {
    expect(await refused({ ...clone(pass), record: clone(fail.record) })).toMatch(/signed decision is a fail|facts differ/);
  });

  it('a changed record: a check result, a signature, the decision, the work put back, a detail added', async () => {
    const edits: [string, (r: J) => void, RegExp][] = [
      ['a check result', (r) => (r.judgment.deterministic[1].passed = false), /evidence check failed/],
      ['the record signature', (r) => (r.judgment.signature = `${r.judgment.signature.slice(0, 10)}${r.judgment.signature[10] === 'a' ? 'b' : 'a'}${r.judgment.signature.slice(11)}`), /evidence check failed/],
      ['the decision outcome in the log', (r) => (r.events.find((e: J) => e.type === 'judgment.decided').payload.outcome = 'reject'), /evidence check failed/],
      ['the work put back', (r) => (r.ciphertext = bundleOf(PASS).ciphertext), /evidence check failed.*the work is left out/],
      ['a check detail', (r) => (r.judgment.deterministic[0].detail = 'customer_id,email'), /check's detail/],
      ['a screen signal detail', (r) => r.judgment.screen.signals.push({ kind: 'zero_width', detail: 'x' }), /screen signal's detail/],
      ['no notes', (r) => delete r.judgment.notes, /evidence check failed/],
    ];
    for (const [name, edit, why] of edits) {
      const l: J = clone(pass);
      edit(l.record);
      expect(await refused(l), name).toMatch(why);
    }
  });

  it("a stated field outside its shape; the stated values themselves are nobody's check", async () => {
    expect(await refused({ ...clone(pass), stated: { orderPlacedBy: 'robot' } })).toMatch(/agent or person/);
    expect(await refused({ ...clone(pass), stated: { orderPlacedBy: 'agent', paid: 'yes' } })).toMatch(/nothing else/);
    expect(await refused({ ...clone(pass), stated: { orderPlacedBy: 'agent', invoice: 'a\nb' } })).toMatch(/printable ASCII/);
    await expect(checkLetter({ ...clone(pass), stated: { orderPlacedBy: 'person' } })).resolves.toBeTruthy();
  });

  it("another deal's chain receipt", async () => {
    expect(await refused(clone(pass), receiptOf(FAIL))).toMatch(/chain receipt/);
  });
});

describe('the work-omitted option of the evidence check', () => {
  it('needs the work left out, and the plain check still needs the work', async () => {
    const full = bundleOf(PASS);
    const r = await checkBundle(full, { workOmitted: true });
    expect(r.ok === false && r.failed).toBe('the work is left out');
    const plain = await checkBundle({ ...full, ciphertext: '0x' });
    expect(plain.ok === false && plain.failed).toBe('deal record: ciphertext sha256');
  });
});

describe('the command', () => {
  const dir = mkdtempSync(join(tmpdir(), 'release-letter-'));
  const bundle = join(dir, 'deal.json');
  writeFileSync(bundle, JSON.stringify(bundleOf(PASS)));
  writeFileSync(join(dir, 'receipt.json'), JSON.stringify(receiptOf(PASS)));

  it('make writes three files; check passes them, with the pages and the chain read', async () => {
    const m = quiet();
    expect(await main(['make', bundle, '--placed-by', 'agent', '--invoice', 'INV-7'], m.io)).toBe(0);
    expect(m.said.join('\n')).toMatch(/verdict pass on commitment 0xed98/);
    const c = quiet();
    expect(await main(['check', join(dir, 'deal.letter.json'), '--receipt', join(dir, 'receipt.json'), '--page', join(dir, 'deal.letter.md'), '--page', join(dir, 'deal.owner-receipt.md')], c.io)).toBe(0);
    expect(c.said.join('\n')).toMatch(/^PASSED {2}The letter is true to its signed record: verdict pass/);
    expect(c.said.join('\n')).toMatch(/deal\.letter\.md is the letter, word for word/);
    expect(c.said.join('\n')).toMatch(/deal\.owner-receipt\.md is the owner receipt, word for word/);
  });

  it('exit 1 on an edited page or a changed letter', async () => {
    const page = join(dir, 'edited.md');
    writeFileSync(page, readFileSync(join(dir, 'deal.letter.md'), 'utf8').replace('Pass, decided', 'Pass and paid, decided'));
    const c = quiet();
    expect(await main(['check', join(dir, 'deal.letter.json'), '--page', page], c.io)).toBe(1);
    expect(c.said.join('\n')).toMatch(/neither the letter nor the owner receipt/);
    const l = JSON.parse(readFileSync(join(dir, 'deal.letter.json'), 'utf8'));
    l.facts.seller = l.facts.buyer;
    writeFileSync(join(dir, 'changed.letter.json'), JSON.stringify(l));
    const d = quiet();
    expect(await main(['check', join(dir, 'changed.letter.json')], d.io)).toBe(1);
    expect(d.said.join('\n')).toMatch(/^FAILED {2}.*byte for byte/);
    writeFileSync(join(dir, 'changed.letter.json'), `${JSON.stringify(l, null, 2)}\n`);
    const e = quiet();
    expect(await main(['check', join(dir, 'changed.letter.json')], e.io)).toBe(1);
    expect(e.said.join('\n')).toMatch(/^FAILED {2}.*seller/);
  });

  it('exit 2 on a wrong call: no --placed-by, an unknown option, a missing file', async () => {
    expect(await main(['make', bundle], quiet().io)).toBe(2);
    expect(await main(['make', bundle, '--placed-by', 'robot'], quiet().io)).toBe(2);
    expect(await main(['check', bundle, '--out', 'x'], quiet().io)).toBe(2);
    expect(await main(['check', join(dir, 'missing.json')], quiet().io)).toBe(2);
    expect(await main(['--help'], quiet().io)).toBe(0);
  });

  it('make refuses a bundle that fails the evidence check', async () => {
    const b = bundleOf(PASS);
    b.judgment.deterministic[0].passed = false;
    writeFileSync(join(dir, 'bad.json'), JSON.stringify(b));
    expect(await main(['make', join(dir, 'bad.json'), '--placed-by', 'agent'], quiet().io)).toBe(1);
  });
});
