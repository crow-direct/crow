import { RETENTION_DAYS, type FeedbackStore, type StoredReport } from '@holdback/operator';
import type { Hex32 } from '@holdback/core';

export interface KvNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

const TTL_SEC = RETENTION_DAYS * 86_400;
const NOTICES = 'nf:index';
const MAX_NOTICES = 50;

export interface FeedbackNotice {
  ref: string;
  receivedAt: string;
}

const newRef = (): string => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');

export class KvFeedbackStore implements FeedbackStore {
  constructor(private readonly kv: KvNamespace) {}

  async get(id: string): Promise<StoredReport | undefined> {
    const v = await this.kv.get(`fb:${id}`);
    return v === null ? undefined : (JSON.parse(v) as StoredReport);
  }

  async firstWith(fingerprint: Hex32): Promise<string | undefined> {
    return (await this.kv.get(`fp:${fingerprint}`)) ?? undefined;
  }

  async add(report: StoredReport): Promise<void> {
    await this.kv.put(`fb:${report.id}`, JSON.stringify(report), { expirationTtl: TTL_SEC });
    if (!report.duplicateOf) await this.kv.put(`fp:${report.fingerprint}`, report.id, { expirationTtl: TTL_SEC });
    const ref = newRef();
    await this.kv.put(`nf:ref:${ref}`, report.id, { expirationTtl: TTL_SEC });
    const notices = [...(await this.notices()), { ref, receivedAt: report.receivedAt }].slice(-MAX_NOTICES);
    await this.kv.put(NOTICES, JSON.stringify(notices), { expirationTtl: TTL_SEC });
  }

  async notices(): Promise<FeedbackNotice[]> {
    const raw = await this.kv.get(NOTICES);
    if (raw === null) return [];
    try {
      const list = JSON.parse(raw) as unknown;
      return Array.isArray(list) ? list.filter((n): n is FeedbackNotice => typeof n?.ref === 'string' && typeof n?.receivedAt === 'string').map((n) => ({ ref: n.ref, receivedAt: n.receivedAt })) : [];
    } catch {
      return [];
    }
  }
}
