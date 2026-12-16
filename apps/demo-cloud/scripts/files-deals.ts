import { randomFillSync } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { FILES_LIMITS, filesWindowSec } from '@holdback/judgment';
import type { Agent } from '../../../examples/agent.ts';
import { packFolder } from '../../../examples/pack-files.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const MIB = 1_048_576;
export const MAX_BYTES = FILES_LIMITS.maxBytes;
export const WINDOW_SEC = filesWindowSec(MAX_BYTES);
export const SIZES = { small: { photos: 2, photoBytes: 8_000_000, logBytes: 4_000_000 }, real: { photos: 24, photoBytes: 10 * MIB, logBytes: 16_000_000 } } as const;
export const bytesOf = (s: (typeof SIZES)[keyof typeof SIZES]) => s.photos * s.photoBytes + s.logBytes;
export const KINDS = ['complete', 'missing', 'late'] as const;
export type Kind = (typeof KINDS)[number];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sec = (ms: number) => Math.round(ms / 100) / 10;

function randomFile(path: string, bytes: number, head: readonly number[] = []): void {
  const fd = openSync(path, 'w');
  for (let at = 0; at < bytes; ) {
    const block = randomFillSync(Buffer.alloc(Math.min(MIB, bytes - at)));
    if (at === 0) block.set(head);
    at += writeSync(fd, block);
  }
  closeSync(fd);
}

export function flight(folder: string, size: keyof typeof SIZES): string {
  const { photos, photoBytes, logBytes } = SIZES[size];
  mkdirSync(join(folder, 'photos'), { recursive: true });
  for (let n = 1; n <= photos; n++) randomFile(join(folder, 'photos', `DJI_${String(n).padStart(4, '0')}.JPG`), photoBytes, [0xff, 0xd8, 0xff, 0xe1]);
  randomFile(join(folder, 'flight-log.txt'), logBytes);
  return folder;
}

export interface Desk {
  seller: Agent;
  buyer: () => Promise<Agent>;
  clubId: string;
  judges: readonly [string, string, string];
  token: string;
  stores: string;
  send: typeof fetch;
  links: (names: string, folder: string) => readonly string[];
  say: (line: string) => void;
}

export async function fileOffer(d: Pick<Desk, 'buyer' | 'clubId' | 'judges' | 'token' | 'stores'>, from: Agent, deliverWithinSec: number, fundWithinSec = 90) {
  const buyer = await d.buyer();
  const folder = `rehearsal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}/`;
  const store = `${d.stores}${folder}`;
  const [primary, fallback, appeal] = d.judges;
  const o = await from.offer({
    disclosure: 'public', template: 'checks-only', clubId: d.clubId, seller: from.address,
    buyer: { address: buyer.address, encryptionPublicKey: buyer.encryptionPublicKey }, adjudicators: { primary, fallback, appeal },
    price: { token: d.token, amount: '5000000' }, deliverable: { kind: 'dataset', description: 'One flight: photos and a log', format: 'application/json' },
    checks: [{ id: 'files', type: 'files_present', required: true, list: '/files', stores: [store], maxBytes: MAX_BYTES, maxFiles: 100 }],
    timing: { offerExpiresInSec: fundWithinSec - 30, fundWithinSec, deliverWithinSec, judgeWithinSec: WINDOW_SEC, fallbackWithinSec: WINDOW_SEC, appealWindowSec: 0, appealDecideSec: 60 },
  });
  return { ...o, buyer, folder, store };
}
export type Offered = Awaited<ReturnType<typeof fileOffer>>;

export const view = (o: Offered): Promise<J> => o.buyer.call('GET', `/v1/commitments/${o.id}`);

export async function runDeal(d: Desk, kind: Kind, o: { flight: string; work: string; deliverWithinSec: number; fundWithinSec?: number; lateSec: number; delivered?: () => Promise<void> }): Promise<J> {
  const deal = await fileOffer(d, d.seller, o.deliverWithinSec, o.fundWithinSec);
  d.say(`deal ${deal.id}: offered`);
  await deal.buyer.waitFor(deal.id, ['AcceptedByAdjudicator'], 60_000);
  await deal.buyer.agreeAndFund(deal.terms, 10_000_000n);
  d.say('accepted by the judge and paid into the hold');

  const at = join(o.work, deal.id.slice(2, 12));
  mkdirSync(at, { recursive: true });
  try {
    const out = join(at, 'packed');
    writeFileSync(join(at, 'terms.json'), JSON.stringify(deal.terms));
    const pack = (links?: string) => packFolder({ terms: join(at, 'terms.json'), folder: o.flight, out, fetch: d.send, say: () => undefined, ...(links ? { links } : {}) });
    await pack();
    const links = d.links(readFileSync(join(out, 'pieces.txt'), 'utf8'), deal.folder);
    const kept = kind === 'complete' ? links.length : Math.floor(links.length / 2);
    const put = async (link: string) => {
      const hex = new URL(link).pathname.slice(-64);
      const res = await d.send(link, { method: 'PUT', body: new Uint8Array(readFileSync(join(out, 'pieces', hex))), headers: { 'content-type': 'application/octet-stream', 'x-amz-checksum-sha256': Buffer.from(hex, 'hex').toString('base64') } });
      if (!res.ok && res.status !== 409) throw new Error(`the store answered ${res.status} to an upload`);
    };
    const uploading = Date.now();
    if (kind === 'complete') {
      writeFileSync(join(at, 'links.txt'), links.join('\n'));
      const code = await pack(join(at, 'links.txt'));
      if (code !== 0) throw new Error(`pack-files ended with ${code}`);
    } else {
      const due = links.filter((_, i) => i !== kept);
      await Promise.all([0, 1, 2, 3].map(async (lane) => {
        for (let i = lane; i < due.length; i += 4) await put(due[i]!);
      }));
    }
    d.say(`uploaded ${kind === 'complete' ? `all ${links.length}` : `${links.length - 1} of ${links.length}`} pieces in ${sec(Date.now() - uploading)} s`);

    const text = new Uint8Array(readFileSync(join(out, 'delivery.json')));
    await o.delivered?.();
    const sent = Date.now();
    await d.seller.deliver(deal.terms, text);
    const by = Date.parse(deal.terms.timing.deliverBy);
    d.say(`delivered; deliverBy is ${deal.terms.timing.deliverBy}`);
    let arrived: number | undefined;
    if (kind === 'late') {
      for (const end = Date.now() + 300_000; ; await sleep(1_000)) {
        if (((await view(deal)).notices ?? []).some((n: string) => n.includes('for cure'))) break;
        if (Date.now() > end) throw new Error('no judge reported the missing piece within 300 s');
      }
      d.say('the judge reported the missing piece');
      await sleep(Math.max(0, by - Date.now() - o.lateSec * 1000));
      await put(links[kept]!);
      arrived = Date.now();
      d.say(`uploaded the missing piece ${sec(by - arrived)} s before deliverBy`);
    }
    const end = await deal.buyer.waitFor(deal.id, ['Released', 'Refunded'], by - Date.now() + 2 * WINDOW_SEC * 1000 + 120_000);
    const record = await deal.buyer.call<J>('GET', `/v1/commitments/${deal.id}/judgment`).catch(() => null);
    return {
      id: deal.id,
      state: end.escrowState,
      decision: record && record.aggregate.decision !== 'cure' ? `${record.aggregate.decision} by the ${record.role} judge` : 'none: the deadlines ended it',
      secondsAfterDelivery: sec(Date.now() - sent),
      ...(kind === 'missing' ? { secondsAfterDeliverBy: sec(Date.now() - by) } : {}),
      ...(arrived ? { secondsAfterTheMissingPiece: sec(Date.now() - arrived) } : {}),
    };
  } finally {
    rmSync(at, { recursive: true, force: true });
  }
}

export const expected = (kind: Kind) => (kind === 'missing' ? { state: 'Refunded', decision: 'reject by the primary judge' } : { state: 'Released', decision: 'accept by the primary judge' });
export const asExpected = (kind: Kind, r: { state: string; decision: string }) => r.state === expected(kind).state && r.decision === expected(kind).decision;
