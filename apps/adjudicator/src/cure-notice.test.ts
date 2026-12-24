import { readFileSync } from 'node:fs';
import { NO_SEALED_KEY, deliveryHash, sealedKeyHash, signMessage, type Commitment, type Delivery, type Judgment, type Timing } from '@holdback/core';
import { ContentKey, unwrapKey, wrapKey, wrapKeyForRecipients } from '@holdback/core/crypto';
import { fakeProvider, loadRegistry, type JudgeRequest, type RegistryDoc } from '@holdback/judgment';
import { keccak256, recoverMessageAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { demoCsv, DOMAIN, makeCommitment, party, TestSettlement, tusd } from './_sim.js';
import { defaultPolicy, policyHashOf } from './policy.js';
import { Adjudicator, type AdjudicatorConfig, type Defect } from './service.js';

const entry = (id: string, family: string, provider: 'anthropic' | 'openai-compatible') => ({ id, provider, family, model: `${id}-20260601`, status: 'active' as const });
const REGISTRY: RegistryDoc = {
  version: 1,
  judges: [entry('claude-a', 'claude', 'anthropic'), entry('claude-b', 'claude', 'anthropic'), entry('gpt-a', 'gpt', 'openai-compatible'), entry('gpt-b', 'gpt', 'openai-compatible'), entry('qwen-a', 'qwen', 'openai-compatible'), entry('qwen-b', 'qwen', 'openai-compatible')],
};
const reg = (() => {
  const r = loadRegistry(REGISTRY);
  if (!r.ok) throw new Error(r.error.detail);
  return r.value;
})();

const A = party(1);
const B = party(2);
const C = party(3);
const BUYER = party(4);
const SELLER = party(5);
const EXAMPLE = JSON.parse(readFileSync(new URL('../../../spec/examples/commitment.example.json', import.meta.url), 'utf8')) as Commitment;
const CHECKS_ONLY = { deterministicChecks: EXAMPLE.acceptance.deterministicChecks, rubric: { criteria: [], passThreshold: 0 } } as unknown as Commitment['acceptance'];
const DELIVER_BY = '2026-11-01T10:00:00Z';
const BEFORE = '2026-11-01T09:59:30Z';
const STILL_BEFORE = '2026-11-01T09:59:45Z';
const AFTER = '2026-11-01T10:00:30Z';

function bench(p: typeof A, name: string, s: TestSettlement, over: Partial<AdjudicatorConfig> = {}) {
  const calls: JudgeRequest[] = [];
  const inner = fakeProvider({});
  const adj = new Adjudicator({
    address: p.address,
    name,
    signingKey: p.key,
    encryptionSecretKey: p.enc.secretKey,
    seedSecret: keccak256(p.key),
    policy: defaultPolicy(`${name}/p1`),
    registry: reg,
    registryUri: 'file:///config/judges.yaml',
    fee: { min: tusd('25000000') },
    domain: DOMAIN,
    provider: { complete: (r: JudgeRequest) => (calls.push(r), inner.complete(r)) },
    settlement: s,
    trustedAdjudicators: [A.address, B.address, C.address],
    ...over,
  });
  s.register({ ...adj.registration(), pool: {} as never, poolTermsHash: `0x${'00'.repeat(32)}`, status: 'active' });
  return { adj, calls };
}

const recipients = () => [A, B, C, BUYER].map((p) => ({ recipient: p.address, publicKey: p.enc.publicKey }));
const forA = (d: Delivery, f: (k: Delivery['encryptedKeys'][number]) => Delivery['encryptedKeys'][number] | null): Delivery => ({
  ...d,
  encryptedKeys: d.encryptedKeys.flatMap((k) => (k.recipient === A.address ? [f(k)].filter((x) => x !== null) : [k])),
});
const OTHER_KEY = wrapKey(ContentKey.fromBytes(new Uint8Array(32).fill(7)), BUYER.enc.publicKey);
const forBuyer = (d: Delivery, sealed: typeof OTHER_KEY): Delivery => ({
  ...d,
  encryptedKeys: d.encryptedKeys.map((k) => (k.recipient === BUYER.address ? { recipient: k.recipient, ...sealed } : k)),
  buyerSealedKeyHash: sealedKeyHash(BUYER.address, sealed),
});
const buyersCiphertext = (d: Delivery) => d.encryptedKeys.find((k) => k.recipient === BUYER.address)!.ciphertext;

interface Opts {
  phaseOne?: boolean;
  appliesCure?: boolean;
  acceptance?: Commitment['acceptance'];
  release?: Commitment['settlement']['release'];
  plaintext?: string;
  timing?: Partial<Timing>;
  over?: Partial<AdjudicatorConfig>;
  mutate?: (d: Delivery) => Delivery;
}

async function deal(o: Opts = {}) {
  const s = new TestSettlement();
  if (o.phaseOne) s.phaseOne = true;
  if (o.appliesCure) s.appliesCure = true;
  const a = bench(A, 'bench-a', s, o.over);
  const b = bench(B, 'bench-b', s);
  const last = bench(C, 'bench-c', s);
  const c = makeCommitment({ primary: A.address, fallback: B.address, appeal: C.address, policyHash: policyHashOf(a.adj.policy), registryHash: reg.hash, buyer: BUYER, seller: SELLER, acceptance: o.acceptance ?? CHECKS_ONLY, ...(o.release ? { release: o.release } : {}), ...(o.timing ? { timing: o.timing } : {}) });
  s.offer(c);
  await a.adj.runOnce();
  s.fund(c.id);
  s.at('2026-11-01T09:59:00Z');
  await s.deliver(c.id, o.plaintext ?? demoCsv(), recipients(), o.mutate);
  const delivery = s.cases.get(c.id)!.delivery!;
  const bytes = s.blobs.get(delivery.ciphertext.uri)!;
  return { s, a, b, last, c, id: c.id, delivery, bytes };
}

type Deal = Awaited<ReturnType<typeof deal>>;

async function withoutPrimaryEnvelope({ s, id }: Pick<Deal, 's' | 'id'>): Promise<void> {
  const c = s.cases.get(id)!;
  const { signature: _s, ...unsigned } = forA(c.delivery!, () => null); // eslint-disable-line @typescript-eslint/no-unused-vars
  c.delivery = { ...unsigned, signature: await signMessage(SELLER.key, DOMAIN, { ...unsigned, type: 'Delivery' }) };
  c.state = { ...(c.state as object), delivery: c.delivery } as typeof c.state;
}

interface Row {
  defect: Defect;
  code: string;
  mutate?: (d: Delivery) => Delivery;
  after?: (d: Deal) => unknown;
  fix?: (d: Deal) => unknown;
}

const ROWS: Array<[string, Row]> = [
  ['an envelope for the primary that does not open with its key', { defect: 'envelope', code: 'key_unwrap_failed', mutate: (d) => forA(d, (k) => ({ ...k, ciphertext: buyersCiphertext(d) })) }],
  ['a delivery with no envelope for the primary', { defect: 'envelope', code: 'no_envelope', after: (d) => withoutPrimaryEnvelope(d) }],
  [
    'a ciphertext that fails its hash',
    {
      defect: 'ciphertext_hash',
      code: 'ciphertext_hash_mismatch',
      after: ({ s, delivery, bytes }) => s.blobs.set(delivery.ciphertext.uri, new Uint8Array(bytes.length)),
      fix: ({ s, delivery, bytes }) => s.blobs.set(delivery.ciphertext.uri, bytes),
    },
  ],
  [
    'a ciphertext the store says it does not hold',
    {
      defect: 'ciphertext_missing',
      code: 'ciphertext_not_found',
      after: ({ s, delivery }) => ((s.missingBlob = 'not_found'), s.blobs.delete(delivery.ciphertext.uri)),
      fix: ({ s, delivery, bytes }) => s.blobs.set(delivery.ciphertext.uri, bytes),
    },
  ],
  ['a content key that does not decrypt the ciphertext', { defect: 'content_key', code: 'decrypt_failed', mutate: (d) => forA(d, () => wrapKeyForRecipients(ContentKey.fromBytes(new Uint8Array(32).fill(7)), [{ recipient: A.address, publicKey: A.enc.publicKey }])[0]!) }],
  ['a plaintext hash other than the sealed content (it is the cipher\'s associated data, so decryption fails first)', { defect: 'content_key', code: 'decrypt_failed', mutate: (d) => ({ ...d, plaintextSha256: `sha256:${'0'.repeat(64)}` }) }],
  ["a key for the buyer that is not the work's", { defect: 'buyer_key', code: 'buyer_key_mismatch', mutate: (d) => forBuyer(d, OTHER_KEY) }],
  ['a delivery that commits no key for the buyer', { defect: 'buyer_key', code: 'buyer_key_mismatch', mutate: (d) => ({ ...d, buyerSealedKeyHash: NO_SEALED_KEY }) }],
  ['a second key for the buyer beside the one it commits', { defect: 'buyer_key', code: 'buyer_key_mismatch', mutate: (d) => ({ ...d, encryptedKeys: [{ recipient: BUYER.address, ...OTHER_KEY }, ...d.encryptedKeys] }) }],
];

const PROFILES = [
  ['SimChain', false],
  ['the phase-one contracts', true],
] as const;

const CASES = PROFILES.flatMap(([profile, phaseOne]) => ROWS.map(([name, row]) => [`${name} (${profile})`, row, phaseOne] as const));

const recordsOf = (s: TestSettlement, id: string): Judgment[] => [...s.records.values()].filter((r) => r.commitmentId === id);

describe('a broken delivery gets a cure notice before deliverBy and a reject after it (adjudication.md 8.4, ADR-0066)', () => {
  it.each(CASES)('%s: a signed cure notice, no decision, until deliverBy; then a reject that refunds the buyer', async (_name, row, phaseOne) => {
    const d = await deal({ phaseOne, ...(row.mutate ? { mutate: row.mutate } : {}) });
    await row.after?.(d);
    const { s, a, id } = d;

    s.at(BEFORE);
    const first = await a.adj.runOnce();
    expect(first.cured).toEqual([{ commitmentId: id, role: 'primary', defect: row.defect, until: DELIVER_BY, detail: expect.stringContaining('which this adjudicator treats as a mistake, not a verdict') }]);
    expect(first.cured[0]!.detail).toContain(`(${row.defect}: ${row.code})`);
    expect([first.decided, first.refused, s.decisions(id)]).toEqual([[], [], []]);
    expect(s.state(id).kind).toBe('Delivered');
    expect(a.calls).toHaveLength(0);
    const [notice] = recordsOf(s, id);
    expect(recordsOf(s, id)).toHaveLength(1);
    expect(notice!.aggregate.decision).toBe('cure');
    expect(notice!.aggregate.reasons).toEqual([`intake refused the delivery: ${row.code}`, `defect ${row.defect}: a cure notice, not a verdict; it rejects if still there at deliverBy ${DELIVER_BY} (adjudication.md 8.4)`]);
    expect(notice!.panel).toMatchObject({ ran: false, members: [], seedSource: 'commit-reveal', seedCommitment: keccak256(a.adj.seedFor(id)) });
    expect(notice!.panel.seed).toBeUndefined();
    expect((await recoverMessageAddress({ message: { raw: notice!.recordHash }, signature: notice!.signature })).toLowerCase()).toBe(A.address.toLowerCase());

    s.at(STILL_BEFORE);
    const again = await a.adj.runOnce();
    expect(again.cured.map((x) => x.defect)).toEqual([row.defect]);
    expect(recordsOf(s, id)).toHaveLength(1);
    expect(s.decisions(id)).toEqual([]);

    s.at(AFTER);
    const late = await a.adj.runOnce();
    expect(late.decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'reject' }]);
    expect(late.cured).toEqual([]);
    expect(s.state(id).kind).toBe('Refunded');
    expect(a.calls).toHaveLength(0);
    const reject = recordsOf(s, id).at(-1)!;
    expect(reject.aggregate.decision).toBe('reject');
    expect(reject.aggregate.reasons).toEqual([`intake refused the delivery: ${row.code}`, `defect ${row.defect}: no cure fits before deliverBy, so it rejects (adjudication.md 8.4)`]);
  });

  it.each(CASES.filter(([, row]) => row.fix))('%s: fixed before deliverBy, the delivery is judged as usual and settles', async (_name, row, phaseOne) => {
    const d = await deal({ phaseOne });
    await row.after!(d);
    const { s, a, id } = d;
    s.at(BEFORE);
    expect((await a.adj.runOnce()).cured.map((x) => x.defect)).toEqual([row.defect]);
    row.fix!(d);
    s.at(STILL_BEFORE);
    const judged = await a.adj.runOnce();
    expect(judged.decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'accept' }]);
    expect(s.state(id).kind).toBe('Released');
    expect(recordsOf(s, id).map((r) => r.aggregate.decision)).toEqual(['cure', 'accept']);
  });

  it('a corrected delivery for the same attempt is judged after a cure notice: the notice never locks the attempt', async () => {
    const { s, a, c, id, delivery } = await deal();
    const { signature: _s, ...unsigned } = { ...delivery, plaintextSha256: `sha256:${'0'.repeat(64)}` as Delivery['plaintextSha256'] }; // eslint-disable-line @typescript-eslint/no-unused-vars
    const broken = { ...unsigned, signature: await signMessage(SELLER.key, DOMAIN, { ...unsigned, type: 'Delivery' }) };
    s.at(BEFORE);
    const task = { commitment: c, role: 'primary' as const, attempt: 1, deadline: c.timing.judgeBy };
    const cured = await a.adj.decideTask({ ...task, delivery: broken });
    expect(cured.ok && cured.value.decision === null && 'cure' in cured.value ? cured.value.cure?.defect : null).toBe('content_key');
    const judged = await a.adj.decideTask({ ...task, delivery });
    expect(judged.ok && judged.value.decision?.outcome).toBe('accept');
    expect(recordsOf(s, id).map((r) => r.aggregate.decision)).toEqual(['cure', 'accept']);
  });

  it('a defect rejects at once when the turn leaves less than the cure margin after deliverBy; a margin of 0 still cures', async () => {
    const timing = { judgeBy: '2026-11-01T10:00:30Z', fallbackBy: '2026-11-01T10:02:30Z' };
    const mutate = (d: Delivery) => ({ ...d, plaintextSha256: `sha256:${'0'.repeat(64)}` as Delivery['plaintextSha256'] });
    const tight = await deal({ timing, mutate });
    tight.s.at(BEFORE);
    const now = await tight.a.adj.runOnce();
    expect([now.cured, now.decided]).toEqual([[], [{ commitmentId: tight.id, role: 'primary', outcome: 'reject' }]]);
    expect(recordsOf(tight.s, tight.id).map((r) => r.aggregate.reasons[1])).toEqual(['defect content_key: no cure fits before deliverBy, so it rejects (adjudication.md 8.4)']);
    const zero = await deal({ timing, mutate, over: { cureMarginSec: 0 } });
    zero.s.at(BEFORE);
    expect((await zero.a.adj.runOnce()).cured.map((x) => x.defect)).toEqual(['content_key']);
    expect(() => bench(A, 'bench-a', new TestSettlement(), { cureMarginSec: -1 })).toThrow(/cureMarginSec must be a whole number of seconds/);
  });

  it('a store that does not answer is the adjudicator\'s own fault: no notice and no decision, before or after deliverBy (8.3)', async () => {
    const { s, a, id, delivery } = await deal();
    s.blobs.delete(delivery.ciphertext.uri);
    for (const at of [BEFORE, AFTER]) {
      s.at(at);
      const r = await a.adj.runOnce();
      expect([r.cured, r.decided]).toEqual([[], []]);
      expect(r.refused).toEqual([{ commitmentId: id, problem: { type: 'adjudicator_unavailable', detail: expect.stringMatching(/was not returned by this adjudicator's store; not judged, retrying on each pass/) } }]);
    }
    expect([recordsOf(s, id), s.decisions(id)]).toEqual([[], []]);
    expect(s.state(id).kind).toBe('Delivered');
  });

  it('a cure notice that fails to publish signs nothing and is published on the next pass', async () => {
    const { s, a, id } = await deal();
    await withoutPrimaryEnvelope({ s, id });
    s.failNextPublishes = 1;
    s.at(BEFORE);
    const first = await a.adj.runOnce();
    expect(first.refused).toEqual([{ commitmentId: id, problem: { type: 'adjudicator_unavailable', detail: expect.stringMatching(/could not publish its cure notice .*nothing signed, retrying on the next pass/) } }]);
    expect([recordsOf(s, id), s.decisions(id)]).toEqual([[], []]);
    s.at(STILL_BEFORE);
    expect((await a.adj.runOnce()).cured.map((x) => x.defect)).toEqual(['envelope']);
    expect(recordsOf(s, id).map((r) => r.aggregate.decision)).toEqual(['cure']);
  });
});

describe('on a settlement that applies cure, the primary signs a cure decision (ADR-0062, crow#982)', () => {
  const NEXT = [
    ['SimChain', false],
    ['the next contract version', true],
  ] as const;
  const NEXT_CASES = NEXT.flatMap(([profile, phaseOne]) => ROWS.map(([name, row]) => [`${name} (${profile})`, row, phaseOne] as const));

  it.each(NEXT_CASES)('%s: a signed cure returns the delivery to Held; the redelivery is judged by the same panel and settles', async (_name, row, phaseOne) => {
    const d = await deal({ phaseOne, appliesCure: true, ...(row.mutate ? { mutate: row.mutate } : {}) });
    await row.after?.(d);
    const { s, a, id } = d;
    s.at(BEFORE);
    const first = await a.adj.runOnce();
    expect(first.decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'cure' }]);
    expect(first.cured).toEqual([]);
    expect(s.state(id).kind).toBe('Held');
    expect(a.calls).toHaveLength(0);
    const [cure] = s.decisions(id);
    expect(cure).toMatchObject({ outcome: 'cure', seed: `0x${'00'.repeat(32)}`, expiresAt: DELIVER_BY });
    expect(cure!.keyForBuyer).toBeUndefined();
    const [record] = recordsOf(s, id);
    expect(record!.aggregate.decision).toBe('cure');
    expect(record!.panel.seed).toBeUndefined();
    expect(cure!.judgmentRecordHash).toBe(record!.recordHash);
    row.fix?.(d);
    s.at(STILL_BEFORE);
    await s.deliver(id, demoCsv(), recipients());
    const judged = await a.adj.runOnce();
    expect(judged.decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'accept' }]);
    expect(s.state(id).kind).toBe('Released');
    expect(recordsOf(s, id).map((r) => r.aggregate.decision)).toEqual(['cure', 'accept']);
  });

  it('after deliverBy a defect still rejects', async () => {
    const d = await deal({ appliesCure: true, mutate: ROWS[0]![1].mutate! });
    d.s.at(AFTER);
    expect((await d.a.adj.runOnce()).decided).toEqual([{ commitmentId: d.id, role: 'primary', outcome: 'reject' }]);
    expect(d.s.state(d.id).kind).toBe('Refunded');
  });

  it.each([
    ['a cap of 0 waives cure: the defect rejects at once', 0, ['reject']],
    ['a cap of 1 returns once, then a second defect rejects', 1, ['cure', 'reject']],
    ['no cap returns every time before deliverBy', undefined, ['cure', 'cure']],
  ] as const)('%s', async (_name, cureCap, outcomes) => {
    const mutate = ROWS[0]![1].mutate!;
    const acceptance = { ...CHECKS_ONLY, ...(cureCap === undefined ? {} : { cureCap }) } as Commitment['acceptance'];
    const { s, a, id } = await deal({ appliesCure: true, acceptance, mutate });
    s.at(BEFORE);
    await a.adj.runOnce();
    if (s.state(id).kind === 'Held') {
      s.at(STILL_BEFORE);
      await s.deliver(id, demoCsv(), recipients(), mutate);
      await a.adj.runOnce();
    }
    expect(s.decisions(id).map((m) => m.outcome)).toEqual(outcomes);
  });

  it('a failed required check before deliverBy is a defect: returned for cure with the check named, and no judge called', async () => {
    const { s, a, id } = await deal({ appliesCure: true, plaintext: 'not,the,agreed\ncolumns\n' });
    s.at(BEFORE);
    const r = await a.adj.runOnce();
    expect(r.decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'cure' }]);
    expect(a.calls).toHaveLength(0);
    const [record] = recordsOf(s, id);
    expect(record!.aggregate.reasons[0]).toMatch(/^required deterministic check failed: /);
    expect(record!.deterministic.some((c) => c.required && !c.passed)).toBe(true);
  });

  it('a failed required check on a settlement that does not apply cure still rejects at once, as before', async () => {
    const { s, a, id } = await deal({ phaseOne: true, plaintext: 'not,the,agreed\ncolumns\n' });
    s.at(BEFORE);
    expect((await a.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'reject' }]);
  });
});

describe('a deal that releases on the decision alone has no cure on a settlement that applies cure: the primary rejects at once (STD-1, D152, crow#1477)', () => {
  const DEFECTS = ROWS.filter(([name]) => name !== 'a delivery that commits no key for the buyer');

  it.each(DEFECTS)('%s', async (_name, row) => {
    const d = await deal({ appliesCure: true, release: 'on_decision', ...(row.mutate ? { mutate: row.mutate } : {}) });
    await row.after?.(d);
    d.s.at(BEFORE);
    expect((await d.a.adj.runOnce()).decided).toEqual([{ commitmentId: d.id, role: 'primary', outcome: 'reject' }]);
    expect(d.s.decisions(d.id).map((m) => m.outcome)).toEqual(['reject']);
    expect(recordsOf(d.s, d.id).map((r) => r.aggregate.decision)).toEqual(['reject']);
    expect(d.s.state(d.id).kind).toBe('Refunded');
    expect(d.a.calls).toHaveLength(0);
  });

  it('a failed required check, with deliverBy 1 s before judgeBy: the primary still decides on its own turn', async () => {
    const { s, a, id } = await deal({ appliesCure: true, release: 'on_decision', plaintext: 'not,the,agreed\ncolumns\n', timing: { judgeBy: '2026-11-01T10:00:01Z' } });
    s.at(BEFORE);
    expect((await a.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'reject' }]);
    expect(s.state(id).kind).toBe('Refunded');
  });
});

describe('a wrong key for the buyer rejects in every role that cannot cure (ADR-0046)', () => {
  const mutate = (d: Delivery) => forBuyer(d, OTHER_KEY);
  const why = (s: TestSettlement, id: string) => recordsOf(s, id).at(-1)!;

  it('the fallback rejects it, calls no judge, and says why; the record shows the work itself was read', async () => {
    const { s, b, id } = await deal({ appliesCure: true, mutate });
    s.at('2026-11-01T10:02:05Z');
    expect((await s.triggerFallback(id)).ok).toBe(true);
    s.at('2026-11-01T10:02:10Z');
    expect((await b.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'fallback', outcome: 'reject' }]);
    expect(b.calls).toHaveLength(0);
    expect(why(s, id).aggregate.reasons[0]).toBe('intake refused the delivery: buyer_key_mismatch');
    expect(why(s, id).intake.plaintextHashVerified).toBe(true);
  });

  it('the appeal adjudicator rejects it too: it opened the work, so the fault is the delivery\'s', async () => {
    const { s, a, last, c, id, delivery } = await deal({ appliesCure: true, mutate });
    s.at(BEFORE);
    const mine = delivery.encryptedKeys.find((k) => k.recipient === A.address)!;
    const key = unwrapKey(mine, A.enc.secretKey);
    const body = {
      type: 'Decision' as const, commitmentId: id, attempt: 1, deliveryHash: deliveryHash(delivery), adjudicator: A.address, role: 'primary' as const, outcome: 'escalate' as const, seed: a.adj.seedFor(id),
      policyHash: c.adjudication.policyHash, registryHash: c.adjudication.registryHash, judgmentRecordHash: keccak256('0x01'), encryptedKeys: wrapKeyForRecipients(key, [{ recipient: C.address, publicKey: C.enc.publicKey }]), nonce: keccak256('0x02'), expiresAt: '2026-11-01T10:02:00Z',
    };
    expect((await s.submit({ ...body, signature: await signMessage(A.key, DOMAIN, body) })).ok).toBe(true);
    expect(s.state(id).kind).toBe('Escalated');
    s.at('2026-11-01T10:00:20Z');
    expect((await last.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'appeal', outcome: 'reject' }]);
    expect(why(s, id).aggregate.reasons[0]).toBe('intake refused the delivery: buyer_key_mismatch');
    expect(last.calls).toHaveLength(0);
  });

  it('on_decision does not excuse a wrong key: one the delivery commits is checked under either rule', async () => {
    const { s, a, id } = await deal({ appliesCure: true, release: 'on_decision', mutate });
    s.at(BEFORE);
    expect((await a.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'reject' }]);
    expect(why(s, id).aggregate.reasons[0]).toBe('intake refused the delivery: buyer_key_mismatch');
  });

  it('on_decision, with a delivery that commits no key: the accept carries the key the adjudicator makes', async () => {
    const { s, a, id, delivery } = await deal({ appliesCure: true, release: 'on_decision', mutate: (d) => ({ ...d, encryptedKeys: d.encryptedKeys.filter((k) => k.recipient !== BUYER.address), buyerSealedKeyHash: NO_SEALED_KEY }) });
    s.at(BEFORE);
    expect((await a.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'accept' }]);
    const content = unwrapKey(delivery.encryptedKeys.find((k) => k.recipient === A.address)!, A.enc.secretKey);
    expect(unwrapKey(s.decisions(id)[0]!.keyForBuyer!, BUYER.enc.secretKey).exportBytes()).toEqual(content.exportBytes());
  });

  it('an accept carries the key the delivery commits, so the settlement takes it', async () => {
    const { s, a, id, delivery } = await deal({ appliesCure: true });
    s.at(BEFORE);
    expect((await a.adj.runOnce()).decided).toEqual([{ commitmentId: id, role: 'primary', outcome: 'accept' }]);
    expect(sealedKeyHash(BUYER.address, s.decisions(id)[0]!.keyForBuyer!)).toBe(delivery.buyerSealedKeyHash);
  });
});
