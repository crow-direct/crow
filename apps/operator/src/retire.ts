import { canonicalJson, dealKeyDigest, isPruned, isSealed, pruneTerms, signMessage, splitNotes, wholeSecond, type Address, type AnyCommitmentTerms, type DealSecret, type DeletionKind, type DeletionRecord, type EscrowState, type Hex32, type HoldbackDomain, type Judgment, type PrunedCommitmentTerms, type Sha256, type Timestamp } from '@holdback/core';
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
export type Final = { state: FinalState; finalAt: Timestamp; source?: 'contract_stage' };
type Item = { kind: DeletionKind; sha256: Sha256 };
type Unsigned = Omit<DeletionRecord, 'signature'>;

export interface RetireDeps {
  storage: RetireStorage;
  now: () => number;
  domain: HoldbackDomain;
  operator: { address: Address; key: Hex };
  cosigners?: ReadonlyArray<{ address: Address; key: Hex }>;
  records: { of(id: Hex32): Judgment[]; replace(r: Judgment): Promise<void> };
  adjudicators: ReadonlyArray<{ address: string; forget(id: Hex32): number }>;
  caches?: ReadonlyArray<{ forget(id: Hex32, state: FinalState): Item[] }>;
  finalEvent(id: Hex32): { seq: number; hash: Hex32 } | null;
  settlement?: { pruneSettled(id: Hex32): Promise<{ removed: Array<{ kind: 'terms_body'; body: unknown }>; events: number[] }>; rewriteEvents(seqs: readonly number[]): Promise<void> };
  references?: {
    uses(): FileUses | Promise<FileUses>;
    sealed?(id: Hex32): Promise<readonly Sha256[] | null>;
    read(hash: Sha256): Promise<Uint8Array | null>;
    remove(hash: Sha256): Promise<void>;
  };
  terms?(id: Hex32): AnyCommitmentTerms | PrunedCommitmentTerms | null;
  counted: (kinds: readonly DeletionKind[]) => void;
}

export function namedFiles(terms: AnyCommitmentTerms | PrunedCommitmentTerms | null | undefined): Sha256[] {
  if (!terms || isPruned(terms) || isSealed(terms)) return [];
  const refs = terms.acceptance.deterministicChecks.flatMap((c) => (c.type === 'reference_row_match_min' ? [c.reference.sha256] : []));
  return [...new Set(refs)].filter((h) => /^sha256:[0-9a-f]{64}$/.test(h));
}

export function isPlainText(bytes: Uint8Array): boolean {
  try {
    return !new TextDecoder('utf-8', { fatal: true }).decode(bytes).includes('\u0000');
  } catch {
    return false;
  }
}

const STORE_ID = /sha256:[0-9a-f]{64}/g;
const NONE: ReadonlySet<Sha256> = new Set();
const anywhere = new WeakMap<object, ReadonlySet<Sha256>>();
const inCiphertext = new WeakMap<object, ReadonlySet<Sha256>>();

function idsIn(v: unknown): ReadonlySet<Sha256> {
  if (!v || typeof v !== 'object') return NONE;
  let ids = anywhere.get(v);
  if (!ids) {
    const json = JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x)) ?? '';
    ids = new Set(json.match(STORE_ID) as Sha256[] | null);
    anywhere.set(v, ids);
  }
  return ids;
}

function ciphertextIdsIn(v: unknown): ReadonlySet<Sha256> {
  if (!v || typeof v !== 'object') return NONE;
  let ids = inCiphertext.get(v);
  if (!ids) {
    const out = new Set<Sha256>();
    for (const [k, x] of Object.entries(v)) for (const id of k === 'ciphertext' ? idsIn(x) : ciphertextIdsIn(x)) out.add(id);
    ids = out;
    inCiphertext.set(v, ids);
  }
  return ids;
}

export class FileUses {
  private readonly open = new Map<Sha256, Hex32[]>();
  private readonly sealed: Hex32[] = [];
  private readonly retired = new Set<Sha256>();

  add(id: Hex32, s: EscrowState, unretired: boolean, extra: readonly unknown[] = [], opened: readonly Sha256[] | null = null): void {
    if (!unretired) {
      for (const part of [s, ...extra]) for (const h of ciphertextIdsIn(part)) this.retired.add(h);
      return;
    }
    if (isSealed(s.terms as AnyCommitmentTerms) && !opened) this.sealed.push(id);
    for (const part of [s, ...extra, opened])
      for (const h of idsIn(part)) {
        const ids = this.open.get(h);
        if (!ids) this.open.set(h, [id]);
        else if (!ids.includes(id)) ids.push(id);
      }
  }

  has(hash: Sha256, except?: Hex32): boolean {
    if (this.retired.has(hash) || this.sealed.some((x) => x !== except)) return true;
    return (this.open.get(hash) ?? []).some((x) => x !== except);
  }
}

function bodyOf(terms: AnyCommitmentTerms | PrunedCommitmentTerms | null | undefined): unknown | null {
  return terms && !isPruned(terms) ? pruneTerms(terms).removed : null;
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
    private readonly files: Set<Sha256>,
    private readonly copies: Map<string, DeletionRecord>,
  ) {}

  private readonly unwritten = new Map<Hex32, number[]>();

  static async load(d: RetireDeps): Promise<Retirement> {
    const done = new Map<Hex32, DeletionRecord>(Array.from(await d.storage.list<DeletionRecord>({ prefix: 'dl:' }), ([k, v]) => [k.slice(3) as Hex32, v]));
    const pending = new Map<Hex32, Unsigned>(Array.from(await d.storage.list<Unsigned>({ prefix: 'dlp:' }), ([k, v]) => [k.slice(4) as Hex32, v]));
    const files = new Set<Sha256>(Array.from((await d.storage.list<true>({ prefix: 'rfp:' })).keys(), (k) => k.slice(4) as Sha256));
    const copies = new Map<string, DeletionRecord>(Array.from(await d.storage.list<DeletionRecord>({ prefix: 'dlo:' }), ([k, v]) => [k.slice(4), v]));
    const r = new Retirement(d, done, pending, files, copies);
    for (const record of done.values()) {
      const fresh = await r.copiesOf(record);
      if (Object.keys(fresh).length === 0) continue;
      await d.storage.put(fresh);
      r.keep(fresh);
    }
    return r;
  }

  private async copiesOf(record: DeletionRecord): Promise<Record<string, DeletionRecord>> {
    const fresh: Record<string, DeletionRecord> = {};
    for (const c of this.d.cosigners ?? []) {
      const at = `${c.address.toLowerCase()}|${record.commitmentId}`;
      if (c.address.toLowerCase() === record.operator.toLowerCase() || this.copies.has(at)) continue;
      const { signature: _s, ...body } = record; // eslint-disable-line @typescript-eslint/no-unused-vars
      const unsigned: Unsigned = { ...body, operator: c.address };
      fresh[`dlo:${at}`] = { ...unsigned, signature: await signMessage(c.key, this.d.domain, unsigned) };
    }
    return fresh;
  }

  private keep(copies: Record<string, DeletionRecord>): void {
    for (const [k, v] of Object.entries(copies)) this.copies.set(k.slice(4), v);
  }

  waitingFiles(): number {
    return this.files.size;
  }

  async sweepFiles(): Promise<number> {
    const refs = this.d.references;
    if (!refs || this.files.size === 0) return 0;
    const uses = await refs.uses();
    let removed = 0;
    for (const h of [...this.files]) {
      if (uses.has(h)) continue;
      const bytes = await refs.read(h);
      if (bytes && isPlainText(bytes)) {
        await refs.remove(h);
        removed++;
      }
      await this.d.storage.delete([`rfp:${h}`]);
      this.files.delete(h);
    }
    if (removed > 0) this.d.counted(['reference_file']);
    return removed;
  }

  private async filesOf(id: Hex32): Promise<readonly Sha256[]> {
    const terms = this.d.terms?.(id);
    if (!terms || isPruned(terms) || !isSealed(terms)) return namedFiles(terms);
    return (await this.d.references!.sealed?.(id)) ?? [];
  }

  private async keepFiles(hashes: readonly Sha256[]): Promise<void> {
    const fresh = hashes.filter((h) => !this.files.has(h));
    for (let i = 0; i < fresh.length; i += DELETE_CHUNK) await this.d.storage.put(Object.fromEntries(fresh.slice(i, i + DELETE_CHUNK).map((h) => [`rfp:${h}`, true])));
    for (const h of fresh) this.files.add(h);
  }

  has(id: Hex32): boolean {
    return this.done.has(id);
  }

  get(id: Hex32, operator?: Address): DeletionRecord | null {
    const record = this.done.get(id);
    if (!record || operator === undefined || operator.toLowerCase() === record.operator.toLowerCase()) return record ?? null;
    return this.copies.get(`${operator.toLowerCase()}|${id}`) ?? null;
  }

  async retire(id: Hex32, final: Final): Promise<DeletionRecord> {
    const named = this.d.references ? await this.filesOf(id) : [];
    const known = this.done.get(id);
    if (known) {
      await this.keepFiles(named);
      const late = this.d.settlement ? await this.d.settlement.pruneSettled(id) : null;
      if (late?.events.length) await this.d.settlement!.rewriteEvents(late.events);
      await this.sweepFiles();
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
    const before = this.pending.get(id);
    const files: Item[] = [];
    const shared: Sha256[] = [];
    const uses = named.length ? await this.d.references!.uses() : null;
    const terms = this.d.terms?.(id);
    const unlisted = !!terms && isSealed(terms as AnyCommitmentTerms);
    for (const h of named) {
      if (unlisted || uses!.has(h, id)) shared.push(h);
      else {
        const bytes = await this.d.references!.read(h);
        if (bytes && isPlainText(bytes)) files.push({ kind: 'reference_file', sha256: h });
      }
    }
    const dealKeys = (await Promise.all(this.d.adjudicators.map((a) => this.d.storage.list<DealSecret>({ prefix: `dk:${a.address.toLowerCase()}|${id}` })))).flatMap((m) => [...m]);
    const body = bodyOf(this.d.terms?.(id));
    const found: Item[] = [
      ...files,
      ...legacy.map((l) => l.item),
      ...kept.flatMap(({ rows }) => [...rows.values()].map((v) => ({ kind: 'adjudicator_copy', sha256: digest(v) }) as Item)),
      ...(body === null ? [] : [{ kind: 'terms_body', sha256: digest(body) } as Item]),
      ...dealKeys.map(([k, v]) => ({ kind: 'deal_key', sha256: typeof v?.publicKey === 'string' ? dealKeyDigest(v.publicKey) : digest({ unreadable: k }) }) as Item),
    ];
    const same = (a: Item, b: Item) => a.kind === b.kind && a.sha256 === b.sha256;
    const merged = before ? [...before.items, ...found.filter((f) => !before.items.some((b) => same(b, f)))] : found;
    const header: Omit<Unsigned, 'items'> = {
      type: 'Deletion',
      commitmentId: id,
      operator: this.d.operator.address,
      finalState: final.state,
      finalAt: wholeSecond(Date.parse(final.finalAt)),
      ...(final.source ? { finalSource: final.source } : {}),
      ...(this.d.finalEvent(id) ? { finalEvent: this.d.finalEvent(id)! } : {}),
      deletedAt: at,
      outsideReach: before?.outsideReach.length ? before.outsideReach : outsideReach(records),
    };
    await this.keepFiles(shared);
    await this.d.storage.put({ [`dlp:${id}`]: { ...header, items: merged } });
    this.pending.set(id, { ...header, items: merged });
    const pruned = this.d.settlement ? await this.d.settlement.pruneSettled(id) : { removed: [], events: [] };
    const events = [...new Set([...(this.unwritten.get(id) ?? []), ...pruned.events])];
    if (events.length) this.unwritten.set(id, events);
    const held = bodyOf(this.d.terms?.(id)) !== null;
    const removed = pruned.removed.map((x) => ({ kind: x.kind, sha256: digest(x.body) }) as Item);
    const settled = [...merged.filter((f) => !(held && f.kind === 'terms_body')), ...removed.filter((r) => !merged.some((m) => same(m, r)))];
    const late = settled.some((f) => f.kind === 'reference_file') ? await this.d.references!.uses() : null;
    const items: Item[] = [];
    for (const f of settled) {
      if (f.kind === 'reference_file' && late!.has(f.sha256, id) && (await this.d.references!.read(f.sha256))) shared.push(f.sha256);
      else items.push(f);
    }
    await this.keepFiles(shared);
    if (items.length !== merged.length || items.some((x, i) => !same(x, merged[i]!))) await this.d.storage.put({ [`dlp:${id}`]: { ...header, items } });
    this.pending.set(id, { ...header, items });
    for (const f of items) if (f.kind === 'reference_file' && (await this.d.references!.read(f.sha256))) await this.d.references!.remove(f.sha256);
    for (const l of legacy) await this.d.records.replace(l.redacted);
    for (const { a, rows } of kept) {
      const keys = [...rows.keys()];
      for (let i = 0; i < keys.length; i += DELETE_CHUNK) await this.d.storage.delete(keys.slice(i, i + DELETE_CHUNK));
      a.forget(id);
    }
    if (dealKeys.length) await this.d.storage.delete(dealKeys.map(([k]) => k));
    if (events.length) {
      await this.d.settlement!.rewriteEvents(events);
      this.unwritten.delete(id);
    }
    const dropped = (this.d.caches ?? []).flatMap((c) => c.forget(id, final.state));
    const unsigned: Unsigned = { ...header, items: [...items, ...dropped.filter((d, i) => !items.some((x) => same(x, d)) && dropped.findIndex((x) => same(x, d)) === i)] };
    if (unsigned.items.length !== items.length) {
      await this.d.storage.put({ [`dlp:${id}`]: unsigned });
      this.pending.set(id, unsigned);
    }
    const record: DeletionRecord = { ...unsigned, signature: await signMessage(this.d.operator.key, this.d.domain, unsigned) };
    const copies = await this.copiesOf(record);
    await this.d.storage.put({ [`dl:${id}`]: record, ...copies });
    await this.d.storage.delete([`dlp:${id}`]);
    this.pending.delete(id);
    this.done.set(id, record);
    this.keep(copies);
    this.d.counted([...new Set(unsigned.items.map((i) => i.kind))]);
    await this.sweepFiles();
    return record;
  }
}
