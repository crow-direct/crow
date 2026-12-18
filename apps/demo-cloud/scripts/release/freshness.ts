import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SEPOLIA_PUBLIC_RPCS } from '@holdback/settlement/live';
import { createPublicClient, http, type PublicClient } from 'viem';
import { BuyContext, buyOnce } from './buy-flow.ts';
import { sleep } from './world.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const LIVE_OPERATORS = ['https://api.crow.direct', 'https://api2.crow.direct'];

export interface Spread {
  n: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export function spread(xs: number[]): Spread {
  const s = [...xs].sort((a, b) => a - b);
  const at = (q: number) => (s.length ? s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]! : null);
  return { n: s.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: s.at(-1) ?? null };
}

type Ev = { seq: number; type: string; at: string; block?: string; id?: string; arrived: number };

async function updatedLag(client: PublicClient, base: string, events: Ev[], log: (s: string) => void): Promise<{ all: Spread; settled: Spread; worst: J[] }> {
  const last = new Map<string, Ev>();
  for (const e of events) if (e.id && e.block) last.set(e.id, e);
  const rows: J[] = [];
  const ids = [...last.keys()];
  log(`reading ${ids.length} deals' updatedAt from ${base}`);
  const times = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 10) {
    await Promise.all(
      ids.slice(i, i + 10).map(async (id) => {
        const e = last.get(id)!;
        const d = (await (await fetch(`${base}/v1/commitments/${id}`)).json()) as J;
        if (!d.updatedAt) return;
        if (!times.has(e.block!)) times.set(e.block!, Number((await client.getBlock({ blockNumber: BigInt(e.block!) })).timestamp));
        rows.push({ id, type: e.type, block: e.block, state: d.escrowState, lagSec: Math.round(Date.parse(d.updatedAt) / 1000 - times.get(e.block!)!) });
      }),
    );
  }
  return { all: spread(rows.map((r) => r.lagSec)), settled: spread(rows.filter((r) => /^settlement\./.test(r.type)).map((r) => r.lagSec)), worst: [...rows].sort((a, b) => b.lagSec - a.lagSec).slice(0, 10) };
}

async function readEvents(base: string, from: number, until: number, ms: number): Promise<Ev[]> {
  const out: Ev[] = [];
  for (const end = Date.now() + ms; Date.now() < end; ) {
    const next = out.length ? out.at(-1)!.seq + 1 : from;
    if (next > until) break;
    out.push(...(await readOnce(base, next, until, end - Date.now())));
    if (out.length && out.at(-1)!.seq >= until) break;
  }
  return out;
}

async function readOnce(base: string, from: number, until: number, ms: number): Promise<Ev[]> {
  const out: Ev[] = [];
  const ctl = new AbortController();
  const stop = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(`${base}/v1/events?from=${from}`, { signal: ctl.signal });
    const reader = r.body!.getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = chunk.split('\n').find((l) => l.startsWith('data: '));
        if (!data) continue;
        const e = JSON.parse(data.slice(6)) as J;
        if (typeof e.seq !== 'number') continue;
        out.push({ seq: e.seq, type: e.type, at: e.at, block: e.payload?.block, id: e.commitmentId, arrived: Date.now() });
        if (e.seq >= until) {
          ctl.abort();
          return out;
        }
      }
    }
  } catch {
    return out;
  } finally {
    clearTimeout(stop);
  }
  return out;
}

async function recordedLag(client: PublicClient, events: Array<{ at: string; block?: string; type: string }>, log: (s: string) => void): Promise<{ all: Spread; byType: Record<string, Spread>; worst: J[] }> {
  const times = new Map<string, number>();
  const blocks = [...new Set(events.filter((e) => e.block).map((e) => e.block!))];
  log(`reading ${blocks.length} block times`);
  for (let i = 0; i < blocks.length; i += 20) {
    await Promise.all(blocks.slice(i, i + 20).map(async (b) => times.set(b, Number((await client.getBlock({ blockNumber: BigInt(b) })).timestamp))));
  }
  const rows = events.filter((e) => e.block && times.has(e.block)).map((e) => ({ type: e.type, block: e.block, lagSec: Math.round(Date.parse(e.at) / 1000 - times.get(e.block!)!) }));
  const byType: Record<string, Spread> = {};
  for (const t of new Set(rows.map((r) => r.type))) byType[t] = spread(rows.filter((r) => r.type === t).map((r) => r.lagSec));
  return { all: spread(rows.map((r) => r.lagSec)), byType, worst: [...rows].sort((a, b) => b.lagSec - a.lagSec).slice(0, 10) };
}

export async function measureLive(minutes: number, log: (s: string) => void): Promise<unknown> {
  const client = createPublicClient({ transport: http(SEPOLIA_PUBLIC_RPCS[1]!, { retryCount: 4, retryDelay: 1_000 }) }) as PublicClient;
  const head = (await (await fetch(`${LIVE_OPERATORS[0]}/.well-known/holdback.json`)).json()) as J;
  const last = Number(head.head.eventSeq);
  log(`reading op1's whole event feed, 0 to ${last}, read-only`);
  const history = await readEvents(LIVE_OPERATORS[0]!, 0, last, 300_000);
  const recorded = await recordedLag(client, history, log);
  log(`recorded "at" minus the block's time, all events with a block: p50 ${recorded.all.p50} s, p95 ${recorded.all.p95} s, max ${recorded.all.max} s (${recorded.all.n})`);
  const updated = await updatedLag(client, LIVE_OPERATORS[0]!, history, log);
  log(`each deal's updatedAt minus the block time of its last event: p50 ${updated.all.p50} s, p95 ${updated.all.p95} s, p99 ${updated.all.p99} s, max ${updated.all.max} s (${updated.all.n} deals)`);
  if (process.env['FRESHNESS_HISTORY_ONLY'] === '1') return { when: new Date().toISOString(), recordedLag: recorded, updatedLag: updated };
  const samples: J[] = [];
  const watch = readEvents(LIVE_OPERATORS[0]!, last + 1, Number.MAX_SAFE_INTEGER, minutes * 60_000);
  log(`sampling both operators and the chain every 15 s for ${minutes} min`);
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await sleep(15_000)) {
    const t = Date.now();
    const [latest, finalized, safe, ...ops] = await Promise.all([client.getBlock({ blockTag: 'latest' }), client.getBlock({ blockTag: 'finalized' }), client.getBlock({ blockTag: 'safe' }), ...LIVE_OPERATORS.map(async (u) => (await (await fetch(`${u}/.well-known/holdback.json`)).json()) as J)]);
    samples.push({
      wall: t,
      head: { block: Number(latest.number), ageSec: Math.round(t / 1000 - Number(latest.timestamp)) },
      finalized: { block: Number(finalized.number), behindHeadBlocks: Number(latest.number - finalized.number!), behindHeadSec: Number(latest.timestamp - finalized.timestamp) },
      safe: { behindHeadBlocks: Number(latest.number - safe.number!) },
      operators: ops.map((o: J) => ({ eventSeq: o.head?.eventSeq, lagSec: o.head?.lagSec, settlementLessLagBehindHeadSec: Math.round(Number(latest.timestamp) - (Date.parse(o.settlementTime) / 1000 - Number(o.head?.lagSec ?? 0))), settlementBehindHeadSec: Math.round(Number(latest.timestamp) - Date.parse(o.settlementTime) / 1000), settlementBehindWallSec: Math.round(t / 1000 - Date.parse(o.settlementTime) / 1000) })),
    });
  }
  const live = await watch;
  const seen = live.filter((e) => e.block);
  const arrivals: J[] = [];
  for (const e of seen) {
    const b = await client.getBlock({ blockNumber: BigInt(e.block!) });
    arrivals.push({ type: e.type, block: e.block, arrivedAfterBlockSec: Math.round(e.arrived / 1000 - Number(b.timestamp)) });
  }
  const r = {
    when: new Date().toISOString(),
    rpc: new URL(SEPOLIA_PUBLIC_RPCS[1]!).origin,
    recordedLag: recorded,
    updatedLag: updated,
    window: {
      minutes,
      samples: samples.length,
      finalizedBehindHeadSec: spread(samples.map((s) => s.finalized.behindHeadSec)),
      finalizedBehindHeadBlocks: spread(samples.map((s) => s.finalized.behindHeadBlocks)),
      headAgeSec: spread(samples.map((s) => s.head.ageSec)),
      settlementBehindHeadSec: LIVE_OPERATORS.map((u, i) => ({ operator: u, ...spread(samples.map((s) => s.operators[i].settlementBehindHeadSec)) })),
      publishedLagSec: [...new Set(samples.flatMap((s) => s.operators.map((o: J) => o.lagSec)))],
      eventsArrived: arrivals,
    },
    samples,
  };
  log(`finalized trails head by ${r.window.finalizedBehindHeadSec.p50} s (p50), ${r.window.finalizedBehindHeadSec.max} s (max); settlementTime vs head: ${r.window.settlementBehindHeadSec.map((s) => `${s.operator} p50 ${s.p50} s max ${s.max} s`).join('; ')}; published lagSec values ${JSON.stringify(r.window.publishedLagSec)}; ${arrivals.length} events arrived in the window`);
  return r;
}

export async function measureLocal(log: (s: string) => void, runs = 3): Promise<unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'crow-freshness-'));
  const c = new BuyContext(dir);
  const transitions: J[] = [];
  try {
    await c.start();
    const seenAt = new Map<number, number>();
    const cursorLag: Array<{ blocks: number; ms: number }> = [];
    let sampling = true;
    const blockWatch = (async () => {
      while (sampling) {
        const n = Number(await c.client.getBlockNumber({ cacheTime: 0 }));
        const t = Date.now();
        for (let b = n; b >= 0 && !seenAt.has(b); b--) seenAt.set(b, t);
        const read = c.world.readCursor();
        if (read !== null) cursorLag.push({ blocks: Math.max(0, n - read), ms: read >= n ? 0 : t - (seenAt.get(read + 1) ?? t) });
        await sleep(100);
      }
    })();
    for (let i = 1; i <= runs; i++) {
      const firsts: Record<string, { chain?: number; op1?: number; op2?: number }> = {};
      let id: string | null = null;
      const before = c.deals.length;
      let watching = true;
      const watcher = (async () => {
        while (watching) {
          if (!id && c.deals.length > before) id = c.deals.at(-1)!;
          if (id) {
            const [chain, ops] = await Promise.all([c.stage(id).catch(() => 'None'), c.operatorsSay(id)]);
            const t = Date.now();
            for (const [k, v] of [['chain', chain], ['op1', ops[0]], ['op2', ops[1]]] as const) {
              const slot = (firsts[v!] ??= {});
              if ((slot as J)[k] === undefined) (slot as J)[k] = t;
            }
          }
          await sleep(100);
        }
      })();
      const r = await buyOnce(c, i);
      watching = false;
      await watcher;
      for (const [state, f] of Object.entries(firsts)) {
        if (f.chain === undefined || !['Held', 'Released'].includes(state)) continue;
        transitions.push({ run: i, state, op1AfterChainMs: f.op1 !== undefined ? f.op1 - f.chain : null, op2AfterChainMs: f.op2 !== undefined ? f.op2 - f.chain : null });
      }
      log(`run ${i}: ${r.clean ? 'clean' : 'unclean'}; ${JSON.stringify(transitions.filter((t) => t.run === i))}`);
    }
    const times = new Map<number, number>();
    const pairs: Array<{ published: number; own: number; window: string }> = [];
    const comparing = async (window: string, ms: number) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
        const read = c.world.readCursor();
        if (read === null) continue;
        if (!times.has(read)) times.set(read, Number((await c.client.getBlock({ blockNumber: BigInt(read) })).timestamp));
        const s = (await (await fetch(`${c.world.urls[0]}/v1/status`)).json()) as J;
        pairs.push({ published: Number(s.head?.lagSec ?? NaN), own: Math.round(Date.now() / 1000 - times.get(read)!), window });
      }
    };
    await comparing('healthy', 15_000);
    for (const n of c.world.rpcNodes) n.faults = { ...n.faults, lagBlocks: 20 };
    await comparing('node 20 blocks behind', 30_000);
    for (const n of c.world.rpcNodes) n.faults = { ...n.faults, lagBlocks: 0 };
    await comparing('honest again', 15_000);
    const fin = await c.client.getBlock({ blockTag: 'finalized' });
    const head = await c.client.getBlock({ blockTag: 'latest' });
    sampling = false;
    await blockWatch;
    const off = pairs.filter((p) => Math.abs(p.published - p.own) > 3);
    const lagSec = { samples: pairs.length, publishedSec: spread(pairs.map((p) => p.published)), ownSec: spread(pairs.map((p) => p.own)), behindWindow: { published: spread(pairs.filter((p) => p.window === 'node 20 blocks behind').map((p) => p.published)), own: spread(pairs.filter((p) => p.window === 'node 20 blocks behind').map((p) => p.own)) }, agreeWithin3s: `${pairs.length - off.length} of ${pairs.length}` };
    log(`head.lagSec against the age of the newest block World has read: ${lagSec.agreeWithin3s} samples agree within 3 s; with the node 20 blocks behind, published max ${lagSec.behindWindow.published.max} s, own max ${lagSec.behindWindow.own.max} s`);
    const lags = transitions.flatMap((t) => [t.op1AfterChainMs, t.op2AfterChainMs]).filter((x): x is number => x !== null);
    const r = { when: new Date().toISOString(), blockTimeSec: 1, pollMs: 200, lagSec, transitions, operatorAfterChainMs: spread(lags), cursorBehindHeadBlocks: spread(cursorLag.map((x) => x.blocks)), oldestUnreadBlockWaitMs: spread(cursorLag.map((x) => x.ms)), samples: cursorLag.length, finalizedBehindHeadBlocks: Number(head.number - fin.number!) };
    log(`operators show a state ${r.operatorAfterChainMs.p50} ms (p50), ${r.operatorAfterChainMs.max} ms (max) after the chain does; World's read cursor trails the head by ${r.cursorBehindHeadBlocks.p50} blocks (p50), ${r.cursorBehindHeadBlocks.max} (max), and the oldest unread block has waited ${r.oldestUnreadBlockWaitMs.p50} ms (p50), ${r.oldestUnreadBlockWaitMs.p95} ms (p95), ${r.oldestUnreadBlockWaitMs.max} ms (max), over ${r.samples} samples; anvil's finalized block trails head by ${r.finalizedBehindHeadBlocks} blocks`);
    return r;
  } finally {
    await c.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
}
