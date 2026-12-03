import { canonicalJson, dealKeyDigest, signMessage, splitNotes, wholeSecond, type Address, type DealSecret, type DeletionKind, type DeletionRecord, type EscrowState, type Hex32, type HoldbackDomain, type Judgment, type Sha256, type Timestamp } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import type { Hex } from 'viem';

export interface RetireStorage {
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
  list<T = unknown>(options: { prefix: string }): Promise<Map<string, T>>;
}

export class MapStorage implements RetireStorage {
  private readonly data = new Map<string, unknown>();
  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }
  async put(entries: Record<string, unknown>): Promise<void> {
    for (const [k, v] of Object.entries(entries)) this.data.set(k, structuredClone(v));
  }
  async delete(keys: string[]): Promise<number> {
    let n = 0;
    for (const k of keys) if (this.data.delete(k)) n++;
    return n;
  }
  async list<T = unknown>(options: { prefix: string }): Promise<Map<string, T>> {
    return new Map([...this.data].filter(([k]) => k.startsWith(options.prefix)).sort(([a], [b]) => (a < b ? -1 : 1)) as Array<[string, T]>);
  }
}

const ZERO_SALT = `0x${'00'.repeat(32)}` as Hex32;
const PLACEHOLDER_MODEL = 'placeholder-';
const DELETE_CHUNK = 128;

export type FinalState = DeletionRecord['finalState'];
type Item = { kind: DeletionKind; sha256: Sha256 };
type Unsigned = Omit<DeletionRecord, 'signature'>;

export interface RetireDeps {
  storage: RetireStorage;
  now: () => number;
  domain: HoldbackDomain;
  operator: { address: Address; key: Hex };
  records: { of(id: Hex32): Judgment[]; replace(r: Judgment): Promise<void> };
  adjudicators: ReadonlyArray<{ address: string; forget(id: Hex32): number }>;
  finalEvent(id: Hex32): { seq: number; hash: Hex32 } | null;
  settlement?: { pruneSettled(id: Hex32): Promise<{ removed: Array<{ kind: 'terms_body'; body: unknown }>; events: number[] }>; rewriteEvents(seqs: readonly number[]): Promise<void> };
  counted: (kinds: readonly DeletionKind[]) => void;
}

function digest(body: unknown): Sha256 {
  let text: string;
  try {
    text = canonicalJson(body);
  } catch {
    text = JSON.stringify(body, (_k, v: unknown) => (v === undefined ? null : typeof v === 'bigint' ? v.toString() : v)) ?? 'null';
  }
  return sha256(new TextEncoder().encode(text));
}

export function legacyText(r: Judgment): unknown | null {
  if (r.notes || r.redacted) return null;
  const { recordHash: _h, signature: _s, recordUri: _u, ...body } = r; // eslint-disable-line @typescript-eslint/no-unused-vars
  return splitNotes(body, ZERO_SALT).notes;
}

export function redactLegacy(r: Judgment, at: Timestamp): Judgment | null {
  if (legacyText(r) === null) return null;
  const { recordHash, signature, recordUri, ...body } = r;
  const { body: stripped } = splitNotes(body, ZERO_SALT);
  return { ...stripped, ...(recordUri !== undefined ? { recordUri } : {}), recordHash, signature, redacted: { at, kinds: ['judge_text'] } };
}

export function awaitsAppealExpiry(s: EscrowState, profile: string | undefined): boolean {
  return profile === 'full' && (s.kind === 'Released' || s.kind === 'Refunded') && s.via.kind === 'first_instance' && (s.via.appeal.kind === 'none' || s.via.appeal.kind === 'open');
}

export function outsideReach(records: readonly Judgment[]): DeletionRecord['outsideReach'] {
  const seen = new Map<string, DeletionRecord['outsideReach'][number]>();
  for (const r of records) {
    if (!r.panel.ran) continue;
    for (const m of r.panel.members) {
      if (m.status === 'recorded' || m.model.startsWith(PLACEHOLDER_MODEL)) continue;
      seen.set(`${m.provider}|${m.model}`, { provider: m.provider, family: m.family, model: m.model });
    }
  }
  return [...seen.values()].sort((a, b) => (a.provider + a.model < b.provider + b.model ? -1 : 1));
}

export class Retirement {
  private constructor(
    private readonly d: RetireDeps,
    private readonly done: Map<Hex32, DeletionRecord>,
    private readonly pending: Map<Hex32, Unsigned>,
  ) {}

  static async load(d: RetireDeps): Promise<Retirement> {
    const done = new Map<Hex32, DeletionRecord>(Array.from(await d.storage.list<DeletionRecord>({ prefix: 'dl:' }), ([k, v]) => [k.slice(3) as Hex32, v]));
    const pending = new Map<Hex32, Unsigned>(Array.from(await d.storage.list<Unsigned>({ prefix: 'dlp:' }), ([k, v]) => [k.slice(4) as Hex32, v]));
    return new Retirement(d, done, pending);
  }

  has(id: Hex32): boolean {
    return this.done.has(id);
  }

  get(id: Hex32): DeletionRecord | null {
    return this.done.get(id) ?? null;
  }

  async retire(id: Hex32, final: { state: FinalState; finalAt: Timestamp }): Promise<DeletionRecord> {
    const known = this.done.get(id);
    if (known) {
      const late = this.d.settlement ? await this.d.settlement.pruneSettled(id) : null;
      if (late?.events.length) await this.d.settlement!.rewriteEvents(late.events);
      return known;
    }
    const at = wholeSecond(this.d.now());
    const records = this.d.records.of(id);
    const legacy = records.flatMap((r) => {
      const text = legacyText(r);
      const redacted = redactLegacy(r, at);
      return text !== null && redacted ? [{ redacted, item: { kind: 'judge_text', sha256: digest(text) } as Item }] : [];
    });
    const kept = await Promise.all(this.d.adjudicators.map(async (a) => ({ a, rows: await this.d.storage.list<unknown>({ prefix: `jd:${a.address.toLowerCase()}|${id}|` }) })));
    const dealKeys = (await Promise.all(this.d.adjudicators.map((a) => this.d.storage.list<DealSecret>({ prefix: `dk:${a.address.toLowerCase()}|${id}` })))).flatMap((m) => [...m]);
    const pruned = this.d.settlement ? await this.d.settlement.pruneSettled(id) : { removed: [], events: [] };
    const found: Item[] = [
      ...legacy.map((l) => l.item),
      ...kept.flatMap(({ rows }) => [...rows.values()].map((v) => ({ kind: 'adjudicator_copy', sha256: digest(v) }) as Item)),
      ...pruned.removed.map((x) => ({ kind: x.kind, sha256: digest(x.body) }) as Item),
      ...dealKeys.map(([k, v]) => ({ kind: 'deal_key', sha256: typeof v?.publicKey === 'string' ? dealKeyDigest(v.publicKey) : digest({ unreadable: k }) }) as Item),
    ];
    const before = this.pending.get(id);
    const items = before ? [...before.items, ...found.filter((f) => !before.items.some((b) => b.kind === f.kind && b.sha256 === f.sha256))] : found;
    const unsigned: Unsigned = {
      type: 'Deletion',
      commitmentId: id,
      operator: this.d.operator.address,
      finalState: final.state,
      finalAt: wholeSecond(Date.parse(final.finalAt)),
      ...(this.d.finalEvent(id) ? { finalEvent: this.d.finalEvent(id)! } : {}),
      deletedAt: at,
      items,
      outsideReach: before?.outsideReach.length ? before.outsideReach : outsideReach(records),
    };
    await this.d.storage.put({ [`dlp:${id}`]: unsigned });
    this.pending.set(id, unsigned);
    for (const l of legacy) await this.d.records.replace(l.redacted);
    for (const { a, rows } of kept) {
      const keys = [...rows.keys()];
      for (let i = 0; i < keys.length; i += DELETE_CHUNK) await this.d.storage.delete(keys.slice(i, i + DELETE_CHUNK));
      a.forget(id);
    }
    if (dealKeys.length) await this.d.storage.delete(dealKeys.map(([k]) => k));
    if (pruned.events.length) await this.d.settlement!.rewriteEvents(pruned.events);
    const record: DeletionRecord = { ...unsigned, signature: await signMessage(this.d.operator.key, this.d.domain, unsigned) };
    await this.d.storage.put({ [`dl:${id}`]: record });
    await this.d.storage.delete([`dlp:${id}`]);
    this.pending.delete(id);
    this.done.set(id, record);
    this.d.counted([...new Set(items.map((i) => i.kind))]);
    return record;
  }
}
