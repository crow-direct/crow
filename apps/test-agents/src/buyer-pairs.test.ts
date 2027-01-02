import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BUDGET, crowBuy, keyFileIn, rig, type Rig, type Run } from './test-buyer-crash.ts';

const PRELOAD = fileURLToPath(new URL('./test-pairs-preload.ts', import.meta.url));
const ID = '0x[0-9a-f]{64}';
const AGREE = `^POST /v1/commitments/${ID}/agree$`;

type Command = 'approve' | 'resume <dir>' | 'resume <dir> <id>' | 'abandon';
const COMMANDS: Record<Command, (id: string) => string[]> = {
  approve: (id) => ['approve', 'deal-1', id, BUDGET],
  'resume <dir>': () => ['resume', 'deal-1'],
  'resume <dir> <id>': (id) => ['resume', 'deal-1', id],
  abandon: (id) => ['abandon', 'deal-1', id],
};

type Point = { at: string; when: 'before' | 'answered' | 'next'; name: string };
const FIRST_REQUEST: Point = { at: '^GET /\\.well-known/holdback\\.json$', when: 'before', name: 'at its first request, before it looks for a funding' };
const FUNDING_POINTS: Point[] = [
  { at: `^GET /v1/commitments/${ID}$`, when: 'before', name: 'at its first read of the deal, before the offer check is saved' },
  { at: '^GET /v1/balances/0x[0-9a-f]{40}$', when: 'before', name: 'at its read of the balance, after the offer check is saved' },
  { at: '^POST /v1/prepare/agree-and-fund$', when: 'before', name: 'at the prepare request, before the funding is saved' },
  { at: AGREE, when: 'before', name: 'at the agree request, after the funding is saved' },
  { at: AGREE, when: 'answered', name: 'once agree answers, before paid is saved' },
  { at: AGREE, when: 'next', name: 'at its next request after agree, after paid is saved' },
];
const ABANDON_POINT: Point = { at: `^GET /v1/commitments/${ID}/events$`, when: 'answered', name: 'once it has read the funding events, before it saves' };

type Start = { name: string; cut: { at: string; mode: 'kill' | 'before' }; points: (x: Command) => Point[] };
const STARTS: Start[] = [
  { name: 'an approved purchase interrupted at the faucet', cut: { at: '^POST /v1/faucet$', mode: 'kill' }, points: (x) => (x === 'abandon' ? [ABANDON_POINT] : [FIRST_REQUEST, ...FUNDING_POINTS]) },
  { name: 'an approval saved with no offer check', cut: { at: `^GET /v1/commitments/${ID}$`, mode: 'before' }, points: (x) => (x === 'abandon' ? [] : FUNDING_POINTS) },
];

type Row = { name: string; start: Start; x: Command; point: Point; y: Command };
const ROWS: Row[] = STARTS.flatMap((start) =>
  (Object.keys(COMMANDS) as Command[]).flatMap((x) =>
    start.points(x).flatMap((point) => (Object.keys(COMMANDS) as Command[]).map((y) => ({ name: `${x} held ${point.name}, then ${y} (from ${start.name})`, start, x, point, y }))),
  ),
);

const TABLE = ROWS.map((row) => [row.name, row] as const);
const OPEN = 'open until resume <dir> lists an approval saved with no offer check';
const unlisted = (row: Row): boolean => row.x === 'resume <dir>' && row.start === STARTS[1];
const HELD = TABLE.filter(([, row]) => !unlisted(row)), NOT_HELD = TABLE.filter(([, row]) => unlisted(row));
const AGREEING = TABLE.filter(([, row]) => !(unlisted(row) && row.y === 'resume <dir>')), DISAGREEING = TABLE.filter(([, row]) => unlisted(row) && row.y === 'resume <dir>');

type Effect = { paid: boolean; work: number; record: boolean };
type Result = { held: boolean; funded: number; agreed: string[]; abandoned: boolean; afterFolder: Effect; afterId: Effect; said: string };

let r: Rig;
beforeAll(async () => {
  r = await rig();
}, 60_000);
afterAll(() => r?.close());

const AT_ONCE = 4;
let running = 0;
const waiting: Array<() => void> = [];
const turn = async (): Promise<void> => {
  if (running >= AT_ONCE) await new Promise<void>((go) => waiting.push(go));
  else running++;
};
const done = (): void => {
  const next = waiting.shift();
  if (next) next();
  else running--;
};

const effect = (dir: string, id: string): Effect => {
  const files = join(dir, 'deal-1-files');
  const names = existsSync(files) ? readdirSync(files).filter((f) => !f.includes('.part-')) : [];
  return { paid: JSON.parse(readFileSync(keyFileIn(dir), 'utf8')).paid !== undefined, work: names.filter((f) => f.startsWith(`${id}.work.`)).length, record: names.some((f) => f.startsWith(`${id}.record`) && f.endsWith('.json')) };
};

async function schedule(row: Row): Promise<Result> {
  await turn();
  const dir = crowBuy();
  const go = join(dir, 'go'), held = join(dir, 'held');
  try {
    const id = await r.offer(dir);
    const cut = await r.buy(dir, COMMANDS.approve(id), row.start.cut);
    if (!/^killed (after|before) /.test(cut.log.at(-1) ?? '')) throw new Error(`the start was not reached: ${cut.stderr}`);
    let ended = false;
    const first = r.buy(dir, COMMANDS[row.x](id), {}, { NODE_OPTIONS: `--import=${PRELOAD}`, PAIR_AT: row.point.at, PAIR_WHEN: row.point.when, PAIR_HELD: held, PAIR_GO: go }).finally(() => (ended = true));
    while (!existsSync(held) && !ended) await new Promise((tick) => setTimeout(tick, 25));
    const wasHeld = existsSync(held);
    const second = await r.buy(dir, COMMANDS[row.y](id));
    writeFileSync(go, '');
    const x = await first;
    const folder = await r.buy(dir, COMMANDS['resume <dir>'](id));
    const afterFolder = effect(dir, id);
    const byId = await r.buy(dir, COMMANDS['resume <dir> <id>'](id));
    const afterId = effect(dir, id);
    const runs: Array<[string, Run]> = [['X', x], ['Y', second], ['resume <dir>', folder], ['resume <dir> <id>', byId]];
    const agreed = [...new Set(runs.flatMap(([, run]) => run.log).flatMap((l) => /\/agree 200 key=(\S+)$/.exec(l)?.[1] ?? []))];
    const abandoned = [[row.x, x] as const, [row.y, second] as const].some(([c, run]) => c === 'abandon' && run.code === 0 && run.stderr.includes(`"abandoned":"${id}"`));
    const said = runs.map(([who, run]) => `${who} exit ${run.code}: ${run.stderr.trim().split('\n').map((l) => l.slice(0, 160)).join(' | ') || '(nothing)'}`).join('\n');
    return { held: wasHeld, funded: (await r.fundings(id)).length, agreed, abandoned, afterFolder, afterId, said: `${wasHeld ? '' : 'X ended before it reached the point, so Y ran after it\n'}${said}` };
  } finally {
    writeFileSync(go, '');
    rmSync(dir, { recursive: true, force: true });
    done();
  }
}

const ran = new Map<string, Promise<Result>>();
const result = (row: Row): Promise<Result> => {
  if (!ran.has(row.name)) ran.set(row.name, schedule(row));
  return ran.get(row.name)!;
};
const TIMEOUT = 900_000;

describe.concurrent('buy.mjs, two runs of one key store: one held at a save, the other run to its end, then the first released', () => {
  it.each(TABLE)('(a) at most one funding: %s', async (_name, row) => {
    const got = await result(row);
    expect(got.funded, got.said).toBeLessThanOrEqual(1);
    expect(got.agreed.length, got.said).toBeLessThanOrEqual(1);
  }, TIMEOUT);

  it.each(TABLE)('(b) a confirmed abandon is never funded: %s', async (_name, row) => {
    const got = await result(row);
    if (got.abandoned) expect(got.funded, got.said).toBe(0);
  }, TIMEOUT);

  const agree = async (_name: string, row: Row): Promise<void> => {
    const got = await result(row);
    expect(got.afterId, got.said).toEqual(got.afterFolder);
  };
  it.each(AGREEING)('(c) resume <dir> and resume <dir> <id> agree afterwards: %s', agree, TIMEOUT);
  it.fails.each(DISAGREEING)(`${OPEN}: (c) resume <dir> and resume <dir> <id> agree afterwards: %s`, agree, TIMEOUT);

  const held = async (_name: string, row: Row): Promise<void> => {
    const got = await result(row);
    expect(got.held, got.said).toBe(true);
  };
  it.each(HELD)('the first run was held at its point: %s', held, TIMEOUT);
  it.fails.each(NOT_HELD)(`${OPEN}: the first run was held at its point: %s`, held, TIMEOUT);
});
