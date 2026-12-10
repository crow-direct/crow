import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_MAX_DATA_CHARS, JUDGED_MAX_PLAINTEXT_BYTES, MAX_PLAINTEXT_BYTES } from '@holdback/judgment';
import { startSimWorld, type SimWorld } from '@holdback/operator';
import type { Hex } from 'viem';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Agent } from './agent.ts';
import { DELIVERY_CAP_MAX_BYTES } from './seller-adapter-api.ts';
import { config as shipped, startSellerAdapter, type RunningAdapter, type SellerAdapterConfig } from './seller-adapter.ts';
import { LARGE_FINDINGS, startStubSellerApi, type StubSellerApi } from './seller-adapter-stub.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const SCOPE = { commit: 'a'.repeat(40), files: ['contracts/Vault.sol'], lines: 3000 };
const VIEW = { kind: 'select-1', include: ['/commit', '/filesReviewed', '/findings/*/id', '/findings/*/severity', '/findings/*/title'] };
const WIDE_VIEW = { kind: 'select-1', include: [''], exclude: ['/findings/*/pocFiles'] };

let world: SimWorld;
let stub: StubSellerApi;
const adapters: RunningAdapter[] = [];
const acct = (label: string) => world.info.accounts.find((a) => a.label === label)!;
const agent = (label: string) => new Agent(world.info.operators, acct(label).privateKey as Hex, Buffer.from(acct(label).encryptionSecretKey, 'base64url'));

beforeAll(async () => {
  world = await startSimWorld({ env: {}, onError: () => {}, maxCiphertextBytes: MAX_PLAINTEXT_BYTES });
  stub = await startStubSellerApi({ port: 0, report: 'large', pollsUntilComplete: 0 });
});
afterAll(async () => {
  await stub.close();
  await world.close();
});
afterEach(async () => {
  for (const a of adapters.splice(0)) await a.close();
});

function template(view: J | undefined): string {
  const rubric = JSON.parse(readFileSync(shipped.template, 'utf8')).optionalRubric;
  const t = {
    deliverable: { kind: 'document', description: 'Security review of the code at commit {{commit}}. Scope: {{files}}. One JSON report with the commit, the files reviewed and the findings; each finding has an id, a severity, a title, its root cause and proof-of-concept files.', format: 'application/json' },
    checks: [{ id: 'report', type: 'json_schema', required: true, schema: { type: 'object', required: ['commit', 'findings'], properties: { findings: { type: 'array', minItems: 1 } } } }],
    rubric,
    ...(view === undefined ? {} : { judgedView: view }),
  };
  const file = join(mkdtempSync(join(tmpdir(), 'crow-1089-')), 'template.json');
  writeFileSync(file, JSON.stringify(t));
  return file;
}

async function adapter(overrides: Partial<SellerAdapterConfig>) {
  const [primary, fallback, appeal] = world.info.adjudicators.map((a) => a.address);
  const lines: string[] = [];
  const running = await startSellerAdapter(
    {
      ...shipped,
      port: 0,
      sellerApi: stub.api,
      termsRules: [],
      reportSalt: false,
      clubId: world.info.clubId,
      adjudicators: { primary: primary!, fallback: fallback!, appeal: appeal! },
      journal: join(mkdtempSync(join(tmpdir(), 'crow-1089-')), 'journal.json'),
      pollMs: 50,
      log: (line) => lines.push(line),
      ...overrides,
    },
    { HOLDBACK_KEY: acct('seller-1').privateKey, HOLDBACK_OPERATORS: world.info.operators.join(',') },
  );
  adapters.push(running);
  return { running, lines };
}

async function quoteAndFund(running: RunningAdapter, buyer: Agent): Promise<Hex> {
  const res = await fetch(`${running.url}/quote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ buyer: buyer.address, buyerEncryptionPublicKey: buyer.encryptionPublicKey, scope: SCOPE }) });
  const q = (await res.json()) as J;
  expect(res.status, JSON.stringify(q)).toBe(200);
  const id = q.commitmentId as Hex;
  await buyer.waitFor(id, ['AcceptedByAdjudicator']);
  const terms = await buyer.call('GET', `/v1/commitments/${id}/terms`);
  delete terms.id;
  delete terms.signatures;
  await buyer.agreeAndFund(terms, BigInt(q.fees.total.amount));
  return id;
}

async function until(what: string, ok: () => boolean, timeoutMs = 20_000): Promise<void> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (ok()) return;
  throw new Error(`timed out waiting for ${what}`);
}

describe('a report over 1 MiB, judged through a view the terms name (ADR-0070, crow#1089)', () => {
  it('a judged deal with a 2.2 MB report settles Released, and the panel read only the view', async () => {
    const { running, lines } = await adapter({ template: template(VIEW), deliveryCapBytes: DELIVERY_CAP_MAX_BYTES });
    const buyer = agent('buyer-1');
    const id = await quoteAndFund(running, buyer);
    const terms = await buyer.call('GET', `/v1/commitments/${id}/terms`);
    expect(terms.acceptance.judgedView).toEqual(VIEW);
    expect(terms.acceptance.rubric.criteria.length).toBeGreaterThan(0);

    const done = await buyer.waitFor(id, ['Released', 'Refunded', 'Escalated']);
    expect(done.escrowState, lines.join('\n')).toBe('Released');
    const report = await buyer.openDelivery(id);
    const delivered = new TextEncoder().encode(report).length;
    expect(delivered).toBeGreaterThan(2_000_000);
    expect(JSON.parse(report).findings).toHaveLength(LARGE_FINDINGS);
    expect(report).toContain('FAIL-ME');

    const record = await buyer.call('GET', `/v1/commitments/${id}/judgment`);
    expect(record.panel.ran).toBe(true);
    expect(record.aggregate.decision).toBe('accept');
    expect(record.intake.bytes).toBe(delivered);
    expect(record.intake.view.bytes).toBeLessThanOrEqual(DEFAULT_MAX_DATA_CHARS);
    expect(record.intake.view.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(lines.join('\n')).toMatch(/preflight: panel/);
  }, 60_000);

  it('a view over the 100,000 characters a panel reads whole is sampled, so the deal escalates (the existing rule)', async () => {
    const { running } = await adapter({ template: template(WIDE_VIEW), deliveryCapBytes: DELIVERY_CAP_MAX_BYTES });
    const buyer = agent('buyer-2');
    const id = await quoteAndFund(running, buyer);
    expect((await buyer.waitFor(id, ['Released', 'Refunded', 'Escalated'])).escrowState).toBe('Escalated');
    const record = await buyer.call('GET', `/v1/commitments/${id}/judgment`);
    expect(record.intake.view.bytes).toBeGreaterThan(DEFAULT_MAX_DATA_CHARS);
    expect(record.intake.view.bytes).toBeLessThanOrEqual(JUDGED_MAX_PLAINTEXT_BYTES);
    expect(record.aggregate.reasons).toContain('the judges saw a sample of the deliverable, not all of it');
  }, 60_000);

  it('the same report under terms with no view is refused before delivery, as the adjudicator would refuse it', async () => {
    const { running, lines } = await adapter({ template: template(undefined), deliveryCapBytes: DELIVERY_CAP_MAX_BYTES });
    const buyer = agent('buyer-2');
    const id = await quoteAndFund(running, buyer);
    await until('the adapter to refuse the result', () => running.deals().find((d) => d.id === id)?.stage === 'refused');
    expect((await buyer.call('GET', `/v1/commitments/${id}`)).escrowState).toBe('Held');
    expect(lines.join('\n')).toMatch(/payload_too_large/);
  }, 60_000);

  it('refuses a configuration whose delivery cap is above what 10 MiB of ciphertext holds', async () => {
    expect(DELIVERY_CAP_MAX_BYTES).toBe(MAX_PLAINTEXT_BYTES - 28);
    await expect(adapter({ template: template(VIEW), deliveryCapBytes: DELIVERY_CAP_MAX_BYTES + 1 })).rejects.toThrow(`deliveryCapBytes must be a whole number of bytes from 1 to ${DELIVERY_CAP_MAX_BYTES}`);
  });
});

describe('a 2.2 MB delivery a buyer accepts early (crow#1089)', () => {
  it('settles with no adjudicator reading it, through the operators\' 10 MiB store', async () => {
    const seller = agent('seller-2');
    const buyer = agent('buyer-2');
    const a = world.info.adjudicators;
    const offer = await seller.offer({
      template: 'checks-only', clubId: world.info.clubId, seller: seller.address,
      buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey },
      adjudicators: { primary: a[0]!.address, fallback: a[1]!.address, appeal: a[2]!.address },
      price: { token: 'tUSD', amount: '25000000' },
      deliverable: { kind: 'dataset', description: 'rows, a 2.2 MB early-accept deal', format: 'text/csv' },
      checks: [{ id: 'cols', type: 'csv_columns_exact', required: true, columns: ['a'] }],
    });
    await buyer.waitFor(offer.id, ['AcceptedByAdjudicator']);
    await buyer.agreeAndFund(offer.terms, 100_000_000n);
    world.silence('primary', true);
    try {
      const work = new TextEncoder().encode(`a\n${'1234567890\n'.repeat(200_000)}`);
      expect(work.length).toBeGreaterThan(2_000_000);
      const { delivery } = await seller.deliverAndShare(offer.terms, work);
      expect(delivery.ciphertext.bytes).toBe(work.length + 28);
      const accepted = await buyer.earlyAccept(offer.terms, delivery);
      expect(accepted.escrowState).toBe('Released');
      expect(await buyer.openDelivery(offer.id)).toBe(new TextDecoder().decode(work));
    } finally {
      world.silence('primary', false);
    }
  }, 60_000);
});
