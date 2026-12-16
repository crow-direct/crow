import { concat, keccak256, recoverTypedDataAddress, stringToHex, type Hex } from 'viem';
import type { Agent } from './agent.ts';
import { reason, retry, short, type Run } from './e2e-run.ts';
import { commitmentIdOf, jcs, jcsHash, openEnvelopeKey, sealKeyTo, TYPES, type Domain } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const ADJUDICATORS = ['adjudicator-1', 'adjudicator-2', 'adjudicator-3'] as const;
export type AdjudicatorRole = (typeof ADJUDICATORS)[number];

export type Script = 'silent' | { decide: 'accept' | 'reject' };

export interface Serving {
  readonly acted: Array<{ id: Hex; did: 'accepted' | 'decided'; outcome?: 'accept' | 'reject' }>;
  readonly errors: string[];
  stop(): Promise<void>;
}

const RENEW_DAYS = 7;
const LIFETIME_DAYS = 30;
const PASS_MS = 3000;
const SINCE_MARGIN_MS = 15_000;

const ZERO32: Hex = `0x${'0'.repeat(64)}`;
const secs = (ts: string) => BigInt(Date.parse(ts) / 1000);
const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
const amt = (a: J) => ({ token: a.token, amount: BigInt(a.amount) });
const lc = (a: string) => a.toLowerCase();
const nap = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

export function adjudicatorTyped(m: J, domain: Domain): J {
  const exp = { nonce: m.nonce, expiresAt: secs(m.expiresAt) };
  const message = (() => {
    switch (m.type) {
      case 'AdjudicatorAcceptance':
        return { commitmentId: m.commitmentId, adjudicator: m.adjudicator, seedCommitment: m.seedCommitment, policyHash: m.policyHash, registryHash: m.registryHash, fee: amt(m.fee), bondReserved: amt(m.bondReserved), ...exp };
      case 'Decision':
        return {
          commitmentId: m.commitmentId, attempt: m.attempt, deliveryHash: m.deliveryHash, adjudicator: m.adjudicator, role: m.role, outcome: m.outcome, seed: m.seed, policyHash: m.policyHash, registryHash: m.registryHash,
          judgmentRecordHash: m.judgmentRecordHash, keyForBuyer: m.keyForBuyer ?? { scheme: '', ciphertext: '' }, appealGround: m.appealGround ?? '',
          beacon: m.beacon ? { ...m.beacon, round: BigInt(m.beacon.round), signature: m.beacon.signature ?? '0x' } : { source: '', round: 0n, value: ZERO32, signature: '0x' },
          encryptedKeys: (m.encryptedKeys ?? []).map((k: J) => ({ recipient: k.recipient, scheme: k.scheme, ciphertext: k.ciphertext, unlock: k.unlock ? { kind: k.unlock.kind, round: BigInt(k.unlock.round ?? 0) } : { kind: '', round: 0n } })),
          ...exp,
        };
      case 'AdjudicatorRegistration':
        return { adjudicator: m.adjudicator, encryptionPublicKey: m.encryptionPublicKey, keyId: m.keyId, policyHash: m.policyHash, registryHash: m.registryHash, fee: amt(m.fee), poolTermsHash: m.poolTermsHash, bodyHash: m.bodyHash, issuedAt: secs(m.issuedAt), ...exp };
    }
    throw new RangeError(`an adjudicator signs no ${m.type} here`);
  })();
  return { domain, types: TYPES, primaryType: m.type, message };
}

export function bodyOf(record: J): J {
  const { registration: _r, bond: _b, observed: _o, ...body } = record; // eslint-disable-line @typescript-eslint/no-unused-vars
  return { ...body, pool: { terms: record.pool.terms } };
}

export function registrationMessageOf(record: J): J {
  const e = record.registration;
  return { type: 'AdjudicatorRegistration', adjudicator: record.address, encryptionPublicKey: record.encryptionPublicKey, keyId: e.keyId, policyHash: record.policyHash, registryHash: record.registry.hash, fee: record.fee.min, poolTermsHash: record.poolTermsHash, bodyHash: e.bodyHash, issuedAt: e.issuedAt, nonce: e.nonce, expiresAt: e.expiresAt };
}

export function recordFor(demo: J, me: { address: string; encryptionPublicKey: string; role: AdjudicatorRole }): J {
  const policy = { ...demo.policy, id: `t-216/${me.role}` };
  return {
    address: lc(me.address), name: `Round 1 test adjudicator (${me.role})`, encryptionPublicKey: me.encryptionPublicKey, affiliations: [],
    policy, registry: demo.registry, policyHash: jcsHash(policy), fee: demo.fee, status: 'active', pool: { terms: demo.pool.terms }, poolTermsHash: jcsHash(demo.pool.terms),
  };
}

export class RoundAdjudicator {
  readonly role: AdjudicatorRole;
  readonly agent: Agent;

  private constructor(r: Run, role: AdjudicatorRole) {
    this.role = role;
    this.agent = r.round.agent(role);
  }

  get address(): string {
    return this.agent.address;
  }

  static async ready(r: Run, role: AdjudicatorRole): Promise<RoundAdjudicator> {
    const a = new RoundAdjudicator(r, role);
    await a.register(r);
    return a;
  }

  async served(): Promise<J | null> {
    try {
      return await retry(() => this.agent.trusted(`/v1/adjudicators/${this.address}`, (x) => ({ ...bodyOf(x), registration: x.registration })));
    } catch (e) {
      if (/not_found/.test(String((e as Error).message))) return null;
      throw e;
    }
  }

  async register(r: Run): Promise<'registered' | 'reused'> {
    const demo = await retry(() => this.agent.trusted(`/v1/adjudicators/${r.round.demo.adjudicators.primary}`, (x) => ({ policy: x.policy, registry: x.registry, fee: x.fee, pool: { terms: x.pool.terms } })));
    const body = recordFor(demo, { address: this.address, encryptionPublicKey: this.agent.encryptionPublicKey, role: this.role });
    const [served, now] = await Promise.all([this.served(), retry(() => this.agent.settlementNow())]);
    if (served && (await this.reusable(served, body, now))) {
      r.say(`${this.role} ${short(this.address)}: its registration is in place (policy ${body.policy.id}, issued ${served.registration.issuedAt}); reused`);
      return 'reused';
    }
    const issuedMs = Math.max(Math.floor(now / 1000) * 1000, served ? Date.parse(served.registration.issuedAt) + 1000 : 0);
    const issuedAt = iso(issuedMs);
    const envelope = { keyId: `t-216/${this.role}/${issuedAt}`, bodyHash: jcsHash(body), issuedAt, nonce: keccak256(concat([this.address as Hex, stringToHex(`holdback/e2e/registration/${issuedAt}`)])), expiresAt: iso(issuedMs + LIFETIME_DAYS * 86_400_000) };
    const message = registrationMessageOf({ ...body, registration: envelope });
    const record = { ...body, registration: { ...envelope, signature: await this.agent.account.signTypedData(adjudicatorTyped(message, this.agent.domain)) } };
    await this.agent.call('POST', '/v1/adjudicators', record);
    for (let tries = 0; ; tries++) {
      const now2 = await this.served().catch(() => null);
      if (lc(now2?.registration?.signature ?? '') === lc(record.registration.signature)) break;
      if (tries === 30) throw new Error(`${this.role} ${this.address}: the operators do not both serve the registration it posted`);
      await nap(1000);
    }
    r.say(`${this.role} ${short(this.address)}: registered through the API, policy ${body.policy.id} with the demo's registry ${short(body.registry.hash)} and fee ${r.round.amount(body.fee.min.amount)}, until ${envelope.expiresAt}`);
    return 'registered';
  }

  private async reusable(served: J, body: J, nowMs: number): Promise<boolean> {
    const e = served.registration;
    if (!e?.signature || jcs(bodyOf(served)) !== jcs(body) || e.bodyHash !== jcsHash(body)) return false;
    if (Date.parse(e.expiresAt) - nowMs < RENEW_DAYS * 86_400_000) return false;
    const signer = await recoverTypedDataAddress({ ...adjudicatorTyped(registrationMessageOf(served), this.agent.domain), signature: e.signature }).catch(() => null);
    return lc(signer ?? '') === this.address;
  }

  private seedOf(r: Run, id: Hex): Hex {
    return keccak256(concat([r.round.key(this.role), id, stringToHex('holdback/e2e/seed')]));
  }

  async terms(id: Hex): Promise<J> {
    const { id: _id, signatures: _s, adjudicatorAcceptance: _a, ...terms } = await retry(() => this.agent.trusted(`/v1/commitments/${id}/terms`)); // eslint-disable-line @typescript-eslint/no-unused-vars
    if (commitmentIdOf(terms) !== id) throw new Error(`the terms the operators serve for ${short(id)} do not hash to it`);
    return terms;
  }

  async accept(r: Run, id: Hex, terms: J): Promise<void> {
    const a = terms.adjudication;
    const m = {
      type: 'AdjudicatorAcceptance', commitmentId: id, adjudicator: this.address, seedCommitment: keccak256(this.seedOf(r, id)), policyHash: a.policyHash, registryHash: a.registryHash,
      fee: a.fee, bondReserved: { token: terms.price.token, amount: '0' }, nonce: keccak256(concat([id, stringToHex('holdback/e2e/acceptance')])), expiresAt: terms.timing.offerExpiresAt,
    };
    const signature = await this.agent.account.signTypedData(adjudicatorTyped(m, this.agent.domain));
    await this.agent.call('POST', `/v1/commitments/${id}/acceptance`, { ...m, signature });
    r.say(`${this.role} ${short(this.address)} accepted ${short(id)} as primary`);
  }

  async decide(r: Run, id: Hex, terms: J, outcome: 'accept' | 'reject'): Promise<void> {
    const posted = await retry(() => this.agent.trusted(`/v1/commitments/${id}`, (x) => ({ attempt: x.attempt, deliveryHash: x.deliveryHash ?? null })));
    if (!posted.deliveryHash) throw new Error(`${short(id)} has no posted delivery on both operators yet`);
    let keyForBuyer: J;
    if (outcome === 'accept') {
      const { items } = await retry(() => this.agent.call('GET', `/v1/commitments/${id}/key?recipient=${this.address}`));
      const sealed = sealKeyTo(openEnvelopeKey(items, this.address, this.agent.encryptionSecretKey), terms.buyer, terms.buyerEncryptionPublicKey);
      keyForBuyer = { scheme: sealed.scheme, ciphertext: sealed.ciphertext };
    }
    const a = terms.adjudication;
    const m = {
      type: 'Decision', commitmentId: id, attempt: posted.attempt, deliveryHash: posted.deliveryHash, adjudicator: this.address, role: 'primary', outcome, seed: this.seedOf(r, id),
      policyHash: a.policyHash, registryHash: a.registryHash, judgmentRecordHash: jcsHash({ commitmentId: id, adjudicator: this.address, outcome, by: 'script (T-216 round 1): no judge ran' }),
      ...(keyForBuyer ? { keyForBuyer } : {}), nonce: keccak256(concat([id, stringToHex('holdback/e2e/decision')])), expiresAt: new Date(Date.parse(terms.timing.judgeBy)).toISOString().replace('.000Z', 'Z'),
    };
    const signature = await this.agent.account.signTypedData(adjudicatorTyped(m, this.agent.domain));
    await this.agent.call('POST', `/v1/commitments/${id}/decisions`, { ...m, signature });
    r.say(`${this.role} ${short(this.address)} decided ${short(id)} by script: ${outcome}`);
  }

  async serve(r: Run, script: Script | ((deal: { id: Hex; terms: J }) => Script)): Promise<Serving> {
    const since = (await retry(() => this.agent.settlementNow())) - SINCE_MARGIN_MS;
    const acted: Serving['acted'] = [];
    const errors: string[] = [];
    const terms = new Map<Hex, J | null>();
    const done = new Set<string>();
    const lastError = new Map<Hex, string>();
    let stopped = false;
    const pass = async () => {
      const views: J[] = [];
      let cursor: string | null = null;
      do {
        const page: J = await retry(() => this.agent.call('GET', `/v1/commitments?party=${this.address}&role=adjudicator&escrowState=Offered&escrowState=Delivered&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`));
        views.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      for (const v of views) {
        if (stopped) return;
        const id = v.commitmentId as Hex;
        try {
          if (!terms.has(id)) {
            const t = await this.terms(id);
            const ours = lc(t.buyer) === lc(r.round.address('buyer')) && lc(t.seller) === lc(r.round.address('seller'));
            terms.set(id, lc(t.adjudication.adjudicator) === this.address && ours && Date.parse(t.createdAt) >= since ? t : null);
          }
          const t = terms.get(id);
          if (!t) continue;
          const s = typeof script === 'function' ? script({ id, terms: t }) : script;
          const now = Date.now();
          if (v.escrowState === 'Offered' && !done.has(`${id}/accepted`) && now < Date.parse(t.timing.offerExpiresAt)) {
            await this.accept(r, id, t);
            done.add(`${id}/accepted`);
            acted.push({ id, did: 'accepted' });
          } else if (v.escrowState === 'Delivered' && s !== 'silent' && !done.has(`${id}/decided`) && now < Date.parse(t.timing.judgeBy)) {
            await this.decide(r, id, t, s.decide);
            done.add(`${id}/decided`);
            acted.push({ id, did: 'decided', outcome: s.decide });
          }
        } catch (e) {
          const why = reason(e);
          if (lastError.get(id) !== why) {
            lastError.set(id, why);
            errors.push(`${short(id)}: ${why}`);
            r.say(`${this.role} ${short(this.address)} on ${short(id)}: ${why}; trying again on its next pass`);
          }
        }
      }
    };
    const loop = (async () => {
      while (!stopped) {
        await pass().catch((e) => {
          errors.push(reason(e));
          r.say(`${this.role} ${short(this.address)}: ${reason(e)}; trying again on its next pass`);
        });
        for (let waited = 0; waited < PASS_MS && !stopped; waited += 250) await nap(250);
      }
    })();
    r.say(`${this.role} ${short(this.address)} serves as ${typeof script === 'function' ? 'scripted per deal' : script === 'silent' ? 'silent: it accepts and never decides' : `scripted: it accepts, then decides ${script.decide}`}`);
    return {
      acted,
      errors,
      stop: async () => {
        stopped = true;
        const hold = setInterval(() => undefined, 1000);
        try {
          await loop;
        } finally {
          clearInterval(hold);
        }
      },
    };
  }
}
