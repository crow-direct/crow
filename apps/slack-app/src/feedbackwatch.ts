import type { Alerts } from './alerts.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const REF = /^[0-9a-f]{16}$/;
const AT = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$/;

export class FeedbackWatch {
  private readonly alerts: Pick<Alerts, 'post'>;
  private readonly operator: string;
  private readonly fetcher: typeof fetch;
  private readonly seen = new Set<string>();
  private started = false;

  constructor(alerts: Pick<Alerts, 'post'>, o: { operator?: string; fetch?: typeof fetch } = {}) {
    this.alerts = alerts;
    this.operator = (o.operator ?? 'https://api.crow.direct').replace(/\/+$/, '');
    this.fetcher = o.fetch ?? fetch;
  }

  async tick(): Promise<void> {
    const res = await this.fetcher(`${this.operator}/v1/feedback/notices`, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) return;
    if (!res.ok) throw new Error(`/v1/feedback/notices answered ${res.status}`);
    const body = (await res.json()) as J;
    const items: Array<{ ref: string; at: RegExpExecArray }> = (Array.isArray(body?.items) ? body.items : [])
      .map((x: J) => ({ ref: String(x?.ref), at: AT.exec(String(x?.receivedAt)) }))
      .filter((x: { ref: string; at: RegExpExecArray | null }) => REF.test(x.ref) && x.at);
    const fresh = items.filter((x) => !this.seen.has(x.ref));
    for (const x of fresh) this.seen.add(x.ref);
    if (this.seen.size > 1000) for (const r of [...this.seen].slice(0, this.seen.size - 1000)) this.seen.delete(r);
    if (!this.started) {
      this.started = true;
      return;
    }
    for (const x of fresh) await this.alerts.post(`New feedback received: report ${x.ref} at ${x.at[1]} ${x.at[2]} UTC.`);
  }
}
