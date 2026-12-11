import { readFileSync } from 'node:fs';
import type { Agent } from './agent.ts';

export function strings(v: unknown, out: string[] = [], seen = new Set<unknown>()): string[] {
  if (typeof v === 'string') out.push(v);
  else if (v instanceof Uint8Array) out.push(Buffer.from(v).toString('utf8'));
  else if (v && typeof v === 'object' && !seen.has(v)) {
    seen.add(v);
    if (v instanceof Map)
      for (const [k, x] of v) {
        strings(k, out, seen);
        strings(x, out, seen);
      }
    else if (v instanceof Set) for (const x of v) strings(x, out, seen);
    else
      for (const k of Object.getOwnPropertyNames(v)) {
        out.push(k);
        strings((v as Record<string, unknown>)[k], out, seen);
      }
  }
  return out;
}

export const leaks = (v: unknown, markers: readonly string[]): string[] => {
  const texts = strings(v).map((s) => s.toLowerCase());
  return markers.filter((m) => texts.some((s) => s.includes(m.toLowerCase())));
};

export async function rawGet(url: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  const res = await fetch(url, { headers });
  return { status: res.status, text: await res.text() };
}

export async function sse(api: string, ms = 400): Promise<string> {
  const ctl = new AbortController();
  const stop = setTimeout(() => ctl.abort(), ms);
  let text = '';
  try {
    const res = await fetch(`${api}/v1/events?from=0`, { signal: ctl.signal });
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) text += Buffer.from(chunk).toString('utf8');
  } catch {
    if (!ctl.signal.aborted) throw new Error(`${api}/v1/events did not stream`);
  } finally {
    clearTimeout(stop);
  }
  return text;
}

export function everyRead(with_: { commitmentId: string; buyer: string; seller: string; adjudicator: string; clubId: string; ciphertextId?: string }): string[] {
  const doc = JSON.parse(readFileSync(new URL('../spec/openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, unknown>> };
  const fill: Record<string, string[]> = {
    commitmentId: [with_.commitmentId],
    address: [with_.buyer, with_.seller, with_.adjudicator],
    clubId: [with_.clubId],
    principal: [with_.buyer],
    ciphertextId: with_.ciphertextId ? [with_.ciphertextId] : [],
    feedbackId: ['none'],
  };
  const out: string[] = [];
  for (const [path, methods] of Object.entries(doc.paths)) {
    if (!('get' in methods) || path === '/v1/events') continue;
    const name = /\{(\w+)\}/.exec(path)?.[1];
    if (!name) out.push(path);
    else if (path.includes('/members/')) out.push(path.replace('{clubId}', with_.clubId).replace('{principal}', with_.buyer));
    else for (const v of fill[name] ?? [`unknown-${name}`]) out.push(path.replace(`{${name}}`, v));
  }
  return [...out, `/v1/commitments/${with_.commitmentId}/events?limit=200`, `/v1/commitments/${with_.commitmentId}/key?recipient=${with_.buyer}`, `/v1/commitments/${with_.commitmentId}/key?recipient=${with_.adjudicator}`, `/v1/commitments?party=${with_.buyer}`];
}

export async function scanAsStranger(operators: readonly string[], paths: readonly string[], markers: readonly string[]): Promise<{ read: number; found: Record<string, string[]> }> {
  const found: Record<string, string[]> = {};
  let read = 0;
  for (const api of operators) {
    for (const p of paths) {
      const got = await rawGet(`${api}${p}`);
      read++;
      const hits = leaks(got.text, markers);
      if (hits.length) found[`${api}${p}`] = hits;
    }
    const hits = leaks(await sse(api), markers);
    read++;
    if (hits.length) found[`${api}/v1/events`] = hits;
  }
  return { read, found };
}

export const MARKED = (tag: string) => {
  const m = { description: `mk-desc-${tag}`, notes: `mk-notes-${tag}`, column: `mk-col-${tag}`, checkId: `mk-check-${tag}`, criterionId: `mk-crit-${tag}`, criterion: `mk-rubric-${tag}`, anchor: `mk-anchor-${tag}`, work: `mk-work-${tag}` };
  return {
    markers: Object.values(m),
    deliverable: { kind: 'dataset', description: `customers.csv ${m.description}`, format: 'text/csv', notes: `clause: keep this between us ${m.notes}` },
    acceptance: {
      deterministicChecks: [
        { id: m.checkId, type: 'csv_columns_exact', required: true, columns: ['customer_id', m.column] },
        { id: `${m.checkId}-opt`, type: 'row_count_range', required: false, min: 50, max: 60 },
      ],
      rubric: { criteria: [{ id: m.criterionId, description: `every row is a customer ${m.criterion}`, weight: 1, anchors: { 0: `none ${m.anchor}`, 2: 'half', 4: 'all' } }], passThreshold: 200 },
    },
    work: `customer_id,${m.column}\n1,${m.work}\n`,
  };
};

export async function privatePair(buyerLT: Agent, sellerLT: Agent, clubId: string, price: { token: string; amount: string }): Promise<{ buyer: Agent; seller: Agent }> {
  const { deal: buyer } = await buyerLT.dealKeys(clubId, 'buyer', price);
  const { deal: seller } = await sellerLT.dealKeys(clubId, 'seller', price);
  return { buyer, seller };
}

