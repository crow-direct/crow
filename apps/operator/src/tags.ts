import type { Hex32 } from '@holdback/core';

export const TAG_HEADER = 'Holdback-Tag';

const LABEL = /^[a-z][a-z0-9-]{1,23}$/;
const REF = /^[a-z0-9][a-z0-9_-]{5,47}$/;
const RESERVED_LABELS: ReadonlySet<string> = new Set(['sha256']);

export const isTagLabel = (s: string): boolean => LABEL.test(s) && !RESERVED_LABELS.has(s);

export interface Tag {
  label: string;
  ref?: string;
}

const looksLike = (value: string): string | null =>
  /^0x[0-9a-fA-F]{64}$/.test(value) ? 'a commitment ID' : /^0x[0-9a-fA-F]{40}$/.test(value) ? 'an address' : /^sha256:[0-9a-f]{64}$/.test(value) ? 'a ciphertext ID' : null;

export function parseTag(value: string, labels: readonly string[]): Tag | string {
  const shape = `a tag is a label this node lists (${labels.join(', ')}), alone or followed by ":" and a reference of 6 to 48 characters from a-z, 0-9, "-" and "_" that starts with a letter or digit and not with 0x`;
  const other = looksLike(value);
  if (other) return `${value} is ${other}, not a tag; ${shape}`;
  const at = value.indexOf(':');
  const label = at < 0 ? value : value.slice(0, at);
  if (!isTagLabel(label) || !labels.includes(label)) return `${JSON.stringify(label.slice(0, 64))} is not a label this node lists; ${shape}`;
  if (at < 0) return { label };
  const ref = value.slice(at + 1);
  if (!REF.test(ref) || ref.startsWith('0x')) return `${JSON.stringify(ref.slice(0, 64))} is not a tag reference; ${shape}`;
  return { label, ref };
}

export interface DealTagsOptions {
  labels: readonly string[];
  seatsPanel?: (commitment: object) => boolean;
  rows?: Iterable<readonly [Hex32, string]>;
  untagged?: Iterable<Hex32>;
  save?: (id: Hex32, tag: string | undefined) => void;
}

export class DealTags {
  readonly labels: readonly string[];
  readonly seatsPanel: ((commitment: object) => boolean) | undefined;
  private readonly byDeal = new Map<Hex32, string>();
  private readonly byRef = new Map<string, Hex32>();
  private readonly untagged: Set<Hex32>;
  private readonly posting = new Map<Hex32, Promise<unknown>>();
  private readonly save: (id: Hex32, tag: string | undefined) => void;

  constructor(o: DealTagsOptions) {
    for (const l of o.labels) if (!isTagLabel(l)) throw new Error(`${JSON.stringify(l)} is not a tag label: 2 to 24 characters from a-z, 0-9 and "-", starting with a letter`);
    this.labels = [...o.labels];
    this.seatsPanel = o.seatsPanel;
    this.save = o.save ?? (() => undefined);
    for (const [id, tag] of o.rows ?? []) this.keep(id, tag);
    this.untagged = new Set([...(o.untagged ?? [])].filter((id) => !this.byDeal.has(id)));
  }

  private keep(id: Hex32, tag: string): void {
    this.byDeal.set(id, tag);
    if (tag.includes(':')) this.byRef.set(tag, id);
  }

  get checksOnly(): boolean {
    return this.seatsPanel !== undefined;
  }

  of(id: Hex32): string | undefined {
    return this.byDeal.get(id);
  }

  dealOf(tag: string): Hex32 | undefined {
    return this.byRef.get(tag);
  }

  wasUntagged(id: Hex32): boolean {
    return this.untagged.has(id);
  }

  get size(): number {
    return this.byDeal.size;
  }

  claim(id: Hex32, tag: string): Hex32 | null {
    const other = this.byRef.get(tag);
    if (other !== undefined && other !== id) return other;
    this.keep(id, tag);
    this.save(id, tag);
    return null;
  }

  release(id: Hex32): void {
    const tag = this.byDeal.get(id);
    if (tag === undefined) return;
    this.byDeal.delete(id);
    if (this.byRef.get(tag) === id) this.byRef.delete(tag);
    this.save(id, undefined);
  }

  firstPost<T>(id: Hex32, run: () => Promise<T>): Promise<T> {
    const step = (this.posting.get(id) ?? Promise.resolve()).then(run);
    const settled = step.catch(() => undefined);
    this.posting.set(id, settled);
    void settled.then(() => {
      if (this.posting.get(id) === settled) this.posting.delete(id);
    });
    return step;
  }
}
