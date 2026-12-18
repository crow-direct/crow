import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checked, FAILING, Person, request, scratch, Service, WORK, type Fault, type Kind, type Ran } from './rehearse.ts';

export interface Found {
  held: boolean;
  notes: string[];
}

interface Ctx {
  service: Service;
  root: string;
  perVerdict: number;
}

class Look {
  readonly notes: string[] = [];
  held = true;
  that(ok: boolean, what: string): void {
    if (!ok) this.held = false;
    this.notes.push(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  }
  ran(r: Ran, code: number, what: string): void {
    this.that(r.code === code, `${what}: exit ${r.code}, wanted ${code}${r.code === code ? '' : `\n${r.out.trim().split('\n').slice(-4).map((l) => `       | ${l}`).join('\n')}`}`);
  }
  get found(): Found {
    return { held: this.held, notes: this.notes };
  }
}

const ALONE = ['alone', 'request.json', 'work.md', '--yes'];
const lastLine = (r: Ran) => r.out.trim().split('\n').at(-1) ?? '';
const printed = (r: Ran) => lastLine(r).trim().replace(/^node verdict\.mjs /, '').split(' ');
const flat = (r: Ran) => r.out.replace(/\s+/g, ' ');
const sameSignatures = (s: Service, from: number) => new Set(s.seen.slice(from).filter((x) => x.signatures !== undefined).map((x) => JSON.stringify(x.signatures))).size <= 1;
const shas = (s: Service, from: number) => [...new Set(s.seen.slice(from).flatMap((x) => (x.workSha256 ? [x.workSha256] : [])))];

let n = 0;
const me = (ctx: Ctx, files: Record<string, string> = {}) => new Person(ctx.root, `p${++n}`, { 'request.json': request(), 'work.md': WORK, ...files });

async function pair(ctx: Ctx): Promise<{ buyer: Person; seller: Person }> {
  const buyer = new Person(ctx.root, `p${++n}-buyer`);
  const seller = new Person(ctx.root, `p${n}-seller`, { 'request.json': request(), 'work.md': WORK });
  const url = ctx.service.url;
  const steps: Array<[Person, string[]]> = [[buyer, ['card']], [seller, ['offer', 'request.json', 'work.md', '--buyer', 'buyer.card.json', '--yes']], [buyer, ['sign', 'terms.json', '--yes']]];
  for (const [who, args] of steps) {
    if (args[0] === 'offer') buyer.give('buyer.card.json', seller);
    if (args[0] === 'sign') seller.give('terms.json', buyer);
    const r = await who.run(args, url);
    if (r.code !== 0) throw new Error(`${args[0]} failed: ${r.out}`);
  }
  buyer.give('terms.json', seller);
  return { buyer, seller };
}

async function cleanPair(ctx: Ctx, look: Look, label: string): Promise<void> {
  const { buyer, seller } = await pair(ctx);
  const [from, calls] = [ctx.service.seen.length, ctx.service.judges.calls];
  look.ran(await seller.run(['send', 'terms.json', 'work.md', '--yes'], ctx.service.url), 0, `${label}: the seller sends`);
  seller.give('work.md', buyer);
  const read = await buyer.run(['read', 'terms.json', 'work.md'], ctx.service.url);
  look.ran(read, 0, `${label}: the buyer reads, with the file`);
  look.that(read.out.startsWith('TWO PEOPLE') && read.out.includes('THIS VERDICT CHECKS OUT'), `${label}: the buyer's verdict checks out, for two people`);
  look.that(ctx.service.count('work', from) === 1 && ctx.service.judges.calls - calls === ctx.perVerdict, `${label}: one post of the work, one panel`);
  const [a, b] = [buyer, seller].map((p) => JSON.parse(p.read(p.verdicts()[0]!)).verdict.signature);
  look.that(a === b, `${label}: both hold the same signed verdict`);
}

async function clean(ctx: Ctx, look: Look, label: string): Promise<void> {
  const p = me(ctx);
  const [from, calls] = [ctx.service.seen.length, ctx.service.judges.calls];
  const r = await p.run(ALONE, ctx.service.url);
  look.ran(r, 0, `${label}: alone --yes`);
  look.that(p.verdicts().length === 1, `${label}: one verdict file saved`);
  look.that(ctx.service.count('work', from) === 1, `${label}: the work was posted once (${ctx.service.count('work', from)})`);
  look.that(ctx.service.judges.calls - calls === ctx.perVerdict, `${label}: ${ctx.service.judges.calls - calls} judge calls, one panel of ${ctx.perVerdict}`);
  const c = await checked(p, 'http://127.0.0.1:9');
  look.ran(c, 0, `${label}: check offline with --work and --judge`);
  look.that(c.out.startsWith('THIS VERDICT CHECKS OUT'), `${label}: the check's first line is THIS VERDICT CHECKS OUT`);
}

async function recovers(ctx: Ctx, look: Look, p: Person, args: string[], o: { from: number; calls: number; label: string; workPostsOnRerun?: number; attempt?: number }): Promise<Ran> {
  const rerunFrom = ctx.service.seen.length;
  const r = await p.run(args, ctx.service.url);
  look.ran(r, 0, `${o.label}: the same command run again`);
  const files = p.verdicts();
  look.that(files.length === 1, `${o.label}: one verdict file (${files.join(', ') || 'none'})`);
  if (files.length) look.that(JSON.parse(p.read(files[0]!)).verdict.attempt === (o.attempt ?? 1), `${o.label}: the verdict is attempt ${o.attempt ?? 1}`);
  const calls = ctx.service.judges.calls - o.calls;
  look.that(calls === ctx.perVerdict, `${o.label}: ${calls} judge calls in all, one panel is ${ctx.perVerdict}`);
  look.that(sameSignatures(ctx.service, o.from), `${o.label}: every post carried the same signed terms`);
  look.that(shas(ctx.service, o.from).length <= 1, `${o.label}: every post carried the same file`);
  if (o.workPostsOnRerun !== undefined) look.that(ctx.service.count('work', rerunFrom) === o.workPostsOnRerun, `${o.label}: the run again posted the work ${ctx.service.count('work', rerunFrom)} times, wanted ${o.workPostsOnRerun} (it finds the verdict by reading)`);
  return r;
}

const stopsToRunAgain = (look: Look, r: Ran, label: string, command = /^node verdict\.mjs (alone request\.json work\.md --yes|send terms\.json work\.md --yes|read terms\.json work\.md)$/) => {
  look.ran(r, 2, `${label}: the first run stops, not finished`);
  look.that(command.test(lastLine(r).trim()), `${label}: the last line is the exact command to run again ("${lastLine(r).trim().slice(0, 120)}")`);
};

async function lostReply(ctx: Ctx, look: Look, kind: Kind, how: 'lose-reply' | 'lose-request' = 'lose-reply'): Promise<void> {
  const label = `${how} on ${kind}`;
  const p = me(ctx);
  const [from, calls] = [ctx.service.seen.length, ctx.service.judges.calls];
  ctx.service.arm({ kind, do: how });
  const r = await p.run(ALONE, ctx.service.url);
  ctx.service.arm();
  stopsToRunAgain(look, r, label);
  await recovers(ctx, look, p, printed(r), { from, calls, label, ...(kind === 'work' && how === 'lose-reply' ? { workPostsOnRerun: 0 } : {}) });
}

export const SCENARIOS: ReadonlyArray<[string, (ctx: Ctx) => Promise<Found>]> = [
  ['one person, ten verdicts in a row, each checked offline', async (ctx) => {
    const look = new Look();
    for (let i = 1; i <= 10; i++) await clean(ctx, look, `run ${i}`);
    return look.found;
  }],
  ['two people with their own keys, ten verdicts in a row', async (ctx) => {
    const look = new Look();
    for (let i = 1; i <= 10; i++) await cleanPair(ctx, look, `pair ${i}`);
    return look.found;
  }],
  ...(['terms', 'read'] as const).map((kind): [string, (ctx: Ctx) => Promise<Found>] => [`two people: the reply to ${kind} is lost, and the seller runs send again`, async (ctx) => {
    const look = new Look();
    const { seller } = await pair(ctx);
    const send = ['send', 'terms.json', 'work.md', '--yes'];
    const [from, calls] = [ctx.service.seen.length, ctx.service.judges.calls];
    ctx.service.arm({ kind, do: 'lose-reply' });
    const r = await seller.run(send, ctx.service.url);
    ctx.service.arm();
    stopsToRunAgain(look, r, `send, ${kind} lost`);
    await recovers(ctx, look, seller, printed(r), { from, calls, label: `send, ${kind} lost` });
    return look.found;
  }]),
  ['two people: 429 on the work, then the seller is killed while it waits, then send again', async (ctx) => {
    const look = new Look();
    const { seller } = await pair(ctx);
    const send = ['send', 'terms.json', 'work.md', '--yes'];
    const [from, calls] = [ctx.service.seen.length, ctx.service.judges.calls];
    ctx.service.arm({ kind: 'work', do: '429', retryAfterSec: 30 });
    const r = await seller.run(send, ctx.service.url);
    stopsToRunAgain(look, r, 'send 429');
    look.that(/in 30 seconds/.test(flat(r)) && /attempt 1 of 3/.test(flat(r)), 'send 429: says when, and that the file is still attempt 1 of 3');
    ctx.service.arm({ kind: 'read', nth: 2, do: 'hook', run: () => seller.kill() });
    look.that((await seller.run(send, ctx.service.url)).code === null, 'send killed: the tool did not finish');
    ctx.service.arm();
    await recovers(ctx, look, seller, send, { from, calls, label: 'send again', workPostsOnRerun: 0 });
    return look.found;
  }],
  ...(['discovery', 'terms', 'work', 'read'] as const).map((kind): [string, (ctx: Ctx) => Promise<Found>] => [`alone: the reply to ${kind} is lost`, async (ctx) => {
    const look = new Look();
    await lostReply(ctx, look, kind);
    return look.found;
  }]),
  ['alone: the work never arrives', async (ctx) => {
    const look = new Look();
    await lostReply(ctx, look, 'work', 'lose-request');
    return look.found;
  }],
  ['two people: the reply to the work is lost, and the seller runs send again', async (ctx) => {
    const look = new Look();
    const { buyer, seller } = await pair(ctx);
    const send = ['send', 'terms.json', 'work.md', '--yes'];
    const [from, calls] = [ctx.service.seen.length, ctx.service.judges.calls];
    ctx.service.arm({ kind: 'work', do: 'lose-reply' });
    const r = await seller.run(send, ctx.service.url);
    ctx.service.arm();
    stopsToRunAgain(look, r, 'send');
    await recovers(ctx, look, seller, printed(r), { from, calls, label: 'send', workPostsOnRerun: 0 });
    seller.give('work.md', buyer);
    ctx.service.arm({ kind: 'read', do: 'lose-reply' });
    const b = await buyer.run(['read', 'terms.json', 'work.md'], ctx.service.url);
    ctx.service.arm();
    stopsToRunAgain(look, b, 'read');
    const again = await buyer.run(printed(b), ctx.service.url);
    look.ran(again, 0, 'read: the command it printed');
    look.that(again.out.includes('THIS VERDICT CHECKS OUT'), 'read: the buyer\'s verdict checks out');
    return look.found;
  }],
  ['429 at the front door on the work, then the same command', async (ctx) => {
    const look = new Look();
    const p = me(ctx);
    const [from, calls] = [ctx.service.seen.length, ctx.service.judges.calls];
    ctx.service.arm({ kind: 'work', do: '429', retryAfterSec: 120 });
    const r = await p.run(ALONE, ctx.service.url);
    ctx.service.arm();
    stopsToRunAgain(look, r, '429');
    look.that(/120 seconds|\b\d{2}:\d{2}(:\d{2})? UTC/.test(flat(r)), '429: says when to try again');
    look.that(/attempt 1 of 3/.test(flat(r)) && /no attempt was used/i.test(flat(r)), '429: says no attempt was used, and that the file is still attempt 1 of 3');
    await recovers(ctx, look, p, printed(r), { from, calls, label: '429' });
    return look.found;
  }],
  ['429 from the daily limit on judge calls, then the next day', async (ctx) => {
    const look = new Look();
    await ctx.service.restart({ callsPerDay: 0 });
    const p = me(ctx);
    const [from, calls] = [ctx.service.seen.length, ctx.service.judges.calls];
    const r = await p.run(ALONE, ctx.service.url);
    stopsToRunAgain(look, r, 'judge limit');
    look.that(/\b\d{2}:\d{2}(:\d{2})? UTC|00:00 UTC/.test(flat(r)), 'judge limit: says when to try again');
    await ctx.service.restart();
    await recovers(ctx, look, p, printed(r), { from, calls, label: 'judge limit' });
    return look.found;
  }],
  ['429, then the file changes before the same command runs again', async (ctx) => {
    const look = new Look();
    const p = me(ctx);
    const from = ctx.service.seen.length;
    ctx.service.arm({ kind: 'work', do: '429', retryAfterSec: 1 });
    await p.run(ALONE, ctx.service.url);
    ctx.service.arm();
    writeFileSync(join(p.dir, 'work.md'), `${WORK}A line added later.\n`);
    const changed = await p.run(ALONE, ctx.service.url);
    look.ran(changed, 4, 'changed file: refused');
    look.that(/differs|changed/i.test(flat(changed)), 'changed file: says the file is not the one it tried to send');
    look.that(shas(ctx.service, from).length === 1, `changed file: only the first file was ever posted (${shas(ctx.service, from).length} files)`);
    look.that(sameSignatures(ctx.service, from), 'changed file: no new terms were signed');
    writeFileSync(join(p.dir, 'work.md'), WORK);
    const back = await p.run(ALONE, ctx.service.url);
    look.ran(back, 0, 'changed file: the first file put back goes through');
    return look.found;
  }],
  ['the tool is killed while it waits for the verdict', async (ctx) => {
    const look = new Look();
    const p = me(ctx);
    const [from, calls] = [ctx.service.seen.length, ctx.service.judges.calls];
    ctx.service.arm({ kind: 'read', nth: 2, do: 'hook', run: () => p.kill() });
    const r = await p.run(ALONE, ctx.service.url);
    ctx.service.arm();
    look.that(r.code === null, 'killed: the tool did not finish');
    await recovers(ctx, look, p, ALONE, { from, calls, label: 'killed', workPostsOnRerun: 0 });
    return look.found;
  }],
  ['the service restarts while it judges', async (ctx) => {
    const look = new Look();
    const p = me(ctx);
    const from = ctx.service.seen.length;
    ctx.service.hang();
    ctx.service.arm({ kind: 'read', nth: 2, do: 'hook', run: () => ctx.service.restart() });
    const r = await p.run(ALONE, ctx.service.url, { timeoutMs: 40_000 });
    ctx.service.arm();
    stopsToRunAgain(look, r, 'restart');
    look.that(r.ms < 30_000, `restart: the tool stopped within 30 s (${Math.round(r.ms / 1000)} s)`);
    const calls = ctx.service.judges.calls;
    const again = await p.run(printed(r), ctx.service.url);
    look.ran(again, 0, 'restart: the command it printed');
    look.that(p.verdicts().length === 1 && JSON.parse(p.read(p.verdicts()[0]!)).verdict.attempt === 1, 'restart: one verdict, attempt 1: the lost judging used no attempt');
    look.that(ctx.service.judges.calls - calls === ctx.perVerdict, `restart: the run again cost one panel (${ctx.service.judges.calls - calls} calls)`);
    look.that(sameSignatures(ctx.service, from) && shas(ctx.service, from).length === 1, 'restart: same signed terms and same file throughout');
    return look.found;
  }],
  ['the wrong file is given to read and to check', async (ctx) => {
    const look = new Look();
    const p = me(ctx, { 'other.md': '# Another file\n' });
    look.ran(await p.run(ALONE, ctx.service.url), 0, 'wrong file: the verdict');
    const read = await p.run(['read', 'terms.json', 'other.md'], ctx.service.url);
    look.ran(read, 1, 'wrong file: read says it could not verify');
    look.that(read.out.includes('THE FILE YOU GAVE IS NOT THE ONE THAT WAS JUDGED'), 'wrong file: read names it');
    look.ran(await checked(p, 'http://127.0.0.1:9', 'other.md'), 1, 'wrong file: check says it could not verify');
    return look.found;
  }],
  ["the service's own caps: the fifth file of the day from one client, then the next day", async (ctx) => {
    const look = new Look();
    const own = await new Service({ caps: 'service' }).start();
    try {
      const root = ctx.root;
      const files = Array.from({ length: 5 }, (_, i) => new Person(root, `cap${++n}`, { 'request.json': request(), 'work.md': `${WORK}File ${i + 1}.\n` }));
      for (const [i, p] of files.slice(0, 4).entries()) look.ran(await p.run(ALONE, own.url), 0, `file ${i + 1} of the day`);
      const fifth = files[4]!;
      const r = await fifth.run(ALONE, own.url);
      stopsToRunAgain(look, r, 'the fifth file');
      const midnight = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1)).toISOString().slice(0, 10);
      look.that(new RegExp(`after ${midnight} 00:00:0\\d UTC \\(in \\d+ seconds\\)`).test(flat(r)), `the fifth file: says the next attempt is possible after ${midnight} 00:00 UTC, in seconds`);
      look.that(/No attempt was used: the file is still attempt 1 of 3/.test(flat(r)), 'the fifth file: says no attempt was used');
      const terms = fifth.read('terms.json');
      own.offsetMs = Date.parse(`${midnight}T00:00:05Z`) - Date.now();
      const next = await fifth.run(printed(r), own.url);
      look.ran(next, 0, 'the next day: the command it printed');
      look.that(fifth.read('terms.json') === terms && JSON.parse(fifth.read(fifth.verdicts()[0]!)).verdict.attempt === 1, 'the next day: the same signed terms, attempt 1');
    } finally {
      await own.close();
    }
    return look.found;
  }],
  ['NOT SETTLED with attempts left: exit 2 and the send command, then a changed file decides as attempt 2', async (ctx) => {
    const look = new Look();
    const p = me(ctx);
    ctx.service.judges.unusable = true;
    const r = await p.run(ALONE, ctx.service.url).finally(() => (ctx.service.judges.unusable = false));
    look.ran(r, 2, 'not settled: never 0');
    look.that(/NOT SETTLED/.test(r.out) && /attempt 2 of 3/.test(flat(r)), 'not settled: says so, and that the next file is attempt 2 of 3');
    look.that(lastLine(r).trim() === 'node verdict.mjs send terms.json work.md --yes', `not settled: the last line is the send command ("${lastLine(r).trim()}")`);
    const c = await p.run(['check', p.verdicts()[0]!, '--json', '--work', 'work.md', '--judge', JSON.parse(p.read(p.verdicts()[0]!)).terms.adjudicator], ctx.service.url);
    const j = JSON.parse(c.out) as { result: string; exit: number; verdict: { settled: boolean; accepted: boolean }; next?: string };
    look.that(c.code === 2 && j.exit === 2 && j.result === 'verified' && !j.verdict.settled && !j.verdict.accepted && /attempt 2 of 3/.test(j.next ?? ''), `not settled: check --json exits 2, verified but not settled, with the next step (${c.code}, ${j.result})`);
    writeFileSync(join(p.dir, 'work.md'), `${WORK}Every decision: ship on Friday.\n`);
    const next = await p.run(printed(r), ctx.service.url);
    look.ran(next, 0, 'the changed file: the command it printed');
    look.that(p.verdicts().some((f) => JSON.parse(p.read(f)).verdict.attempt === 2 && JSON.parse(p.read(f)).verdict.outcome === 'accept'), 'the changed file: ACCEPTED as attempt 2');
    return look.found;
  }],
  ['NOT SETTLED on the last attempt: exit 4, new terms needed', async (ctx) => {
    const look = new Look();
    const p = me(ctx, { 'request.json': request({ attempts: 1 }) });
    ctx.service.judges.unusable = true;
    const r = await p.run(ALONE, ctx.service.url).finally(() => (ctx.service.judges.unusable = false));
    look.ran(r, 4, 'last attempt not settled');
    look.that(/no attempt is left/i.test(lastLine(r)), `last attempt: the last line says no attempt is left ("${lastLine(r).trim().slice(0, 100)}")`);
    look.ran(await checked(p, 'http://127.0.0.1:9'), 4, 'last attempt: check exits 4');
    return look.found;
  }],
  ['the judge is busy: exit 2 with the time and the command, then the same file goes through on attempt 1', async (ctx) => {
    const look = new Look();
    const from = ctx.service.seen.length;
    ctx.service.hang();
    const held = Array.from({ length: 4 }, () => me(ctx));
    const waiting = held.map((p) => p.run(ALONE, ctx.service.url, { timeoutMs: 60_000 }));
    for (const end = Date.now() + 20_000; ctx.service.seen.slice(from).filter((x) => x.kind === 'work' && x.status === 200).length < 4 && Date.now() < end; ) await new Promise((r) => setTimeout(r, 100));
    const p = me(ctx);
    const r = await p.run(ALONE, ctx.service.url);
    look.ran(r, 2, 'busy: not finished, not refused');
    look.that(/in 60 seconds/.test(flat(r)) && /No attempt was used: the file is still attempt 1 of 3/.test(flat(r)), 'busy: gives the time, and says no attempt was used');
    look.that(lastLine(r).trim() === 'node verdict.mjs send terms.json work.md --yes', `busy: the last line is the send command ("${lastLine(r).trim()}")`);
    held.forEach((h) => h.kill());
    await Promise.all(waiting);
    await ctx.service.restart();
    const again = await p.run(printed(r), ctx.service.url);
    look.ran(again, 0, 'busy: the command it printed, once the judge has room');
    look.that(p.verdicts().length === 1 && JSON.parse(p.read(p.verdicts()[0]!)).verdict.attempt === 1, 'busy: one verdict, attempt 1');
    return look.found;
  }],
  ['NOT SETTLED, then the same file again unchanged: exit 4, nothing sent', async (ctx) => {
    const look = new Look();
    const p = me(ctx);
    ctx.service.judges.unusable = true;
    look.ran(await p.run(ALONE, ctx.service.url).finally(() => (ctx.service.judges.unusable = false)), 2, 'not settled');
    const from = ctx.service.seen.length;
    for (const args of [['send', 'terms.json', 'work.md', '--yes'], ['send', 'terms.json', '--yes', 'work.md'], ALONE]) {
      const r = await p.run(args, ctx.service.url);
      look.ran(r, 4, `${args.join(' ')}: refused, running it again unchanged will not help`);
      look.that(/change work\.md/.test(flat(r)) && !/change --yes/.test(flat(r)), `${args.join(' ')}: the advice names work.md`);
    }
    look.that(ctx.service.count('work', from) === 0 && p.verdicts().length === 1, `nothing was sent (${ctx.service.count('work', from)} work posts), one verdict file`);
    return look.found;
  }],
  ['NOT SETTLED, then a later attempt ends the terms: the old file exits 4 with no send command', async (ctx) => {
    const look = new Look();
    const p = me(ctx);
    ctx.service.judges.unusable = true;
    look.ran(await p.run(ALONE, ctx.service.url).finally(() => (ctx.service.judges.unusable = false)), 2, 'attempt 1 not settled');
    writeFileSync(join(p.dir, 'old.md'), WORK);
    writeFileSync(join(p.dir, 'work.md'), `${WORK}Every decision: ship on Friday.\n`);
    look.ran(await p.run(['send', 'terms.json', 'work.md', '--yes'], ctx.service.url), 0, 'attempt 2 accepted');
    const from = ctx.service.seen.length;
    for (const args of [['read', 'terms.json', 'old.md'], ['send', 'terms.json', 'old.md', '--yes']]) {
      const r = await p.run(args, ctx.service.url);
      look.ran(r, 4, `${args.join(' ')}: no attempt is left for the old file`);
      look.that(!/attempt [23] of 3/.test(flat(r).replace(/attempt 1 of 3/g, '')) || /ended these terms|are over/.test(flat(r)), `${args.join(' ')}: offers no next attempt`);
      look.that(!/^node verdict\.mjs send /.test(lastLine(r).trim()), `${args.join(' ')}: no send command at the end`);
    }
    look.that(ctx.service.count('work', from) === 0, 'nothing was sent');
    return look.found;
  }],
  ...([
    'the live judge models are not all configured, so this service judges no work that needs a panel. No attempt was used',
    'Crow no longer holds the key for this work',
  ].map((detail): [string, (ctx: Ctx) => Promise<Found>] => [`a permanent refusal on the work, "${detail.slice(0, 40)}…": exit 4, not busy`, async (ctx) => {
    const look = new Look();
    const p = me(ctx);
    ctx.service.arm({ kind: 'work', every: true, do: 'answer', status: 422, type: 'adjudicator_unavailable', detail });
    const runs = [await p.run(ALONE, ctx.service.url), await p.run(['send', 'terms.json', 'work.md', '--yes'], ctx.service.url)];
    ctx.service.arm();
    runs.forEach((r, i) => look.ran(r, 4, `run ${i + 1}`));
    look.that(!/in 60 seconds|Run it after/.test(flat(runs[0]!)), 'no retry time is offered');
    return look.found;
  }])),
  ['the busy text on the terms, not the work: exit 4', async (ctx) => {
    const look = new Look();
    const p = me(ctx);
    ctx.service.arm({ kind: 'terms', do: 'answer', status: 422, type: 'adjudicator_unavailable', detail: 'Crow is judging as much work as it takes at once. No attempt was used; send the same work again in a minute' });
    look.ran(await p.run(ALONE, ctx.service.url), 4, 'busy text on the terms');
    ctx.service.arm();
    return look.found;
  }],
  ['the service says its judges are unavailable: refused before anything is signed, unless the terms need no judge', async (ctx) => {
    const look = new Look();
    const p = me(ctx);
    const from = ctx.service.seen.length;
    ctx.service.arm({ kind: 'discovery', every: true, do: 'rewrite', edit: (d) => (d['signedVerdicts'].judges = 'unavailable') });
    const r = await p.run(ALONE, ctx.service.url);
    look.ran(r, 4, 'judges unavailable');
    look.that(/judges/i.test(flat(r)) && /unavailable|not configured/.test(flat(r)), 'says the judges are unavailable');
    look.that(!p.has('terms.json') && ctx.service.count('terms', from) === 0, 'nothing signed, nothing sent');
    const q = me(ctx, { 'request.json': request({ criteria: [] }) });
    look.ran(await q.run(ALONE, ctx.service.url), 0, 'terms with checks only need no judge, and go through');
    ctx.service.arm();
    return look.found;
  }],
  ['a valid rejection exits 0 and says so', async (ctx) => {
    const look = new Look();
    const p = me(ctx, { 'work.md': FAILING });
    const r = await p.run(ALONE, ctx.service.url);
    look.ran(r, 0, 'rejection: exit 0');
    look.that(/^Verified\. The verdict is REJECTED: the work does not meet the signed terms\. Exit 0 means the verdict is genuine, whatever it says; it does not mean the work was accepted\.$/m.test(r.out), 'rejection: a line says the verdict is verified, REJECTED, and that exit 0 is not acceptance');
    return look.found;
  }],
];

export async function rehearse(args: string[] = []): Promise<number> {
  const only = args[0];
  const { root, drop } = scratch();
  const service = await new Service().start();
  let failed = 0;
  try {
    const probe = new Person(root, 'probe', { 'request.json': request(), 'work.md': WORK });
    const before = service.judges.calls;
    const r = await probe.run(ALONE, service.url);
    if (r.code !== 0) throw new Error(`the first verdict did not finish: ${r.out}`);
    const ctx: Ctx = { service, root, perVerdict: service.judges.calls - before };
    console.log(`Verdict rehearsal: site/verdict.mjs as built, against Crow's demo world in this process, with stand-in judges (${ctx.perVerdict} judge calls a verdict). Nothing leaves this computer.`);
    console.log(Service.capsLine());
    for (const [name, run] of SCENARIOS) {
      if (only && !name.includes(only)) continue;
      const t0 = Date.now();
      const f = await run(ctx).catch((e: unknown) => ({ held: false, notes: [`FAIL stopped: ${(e as Error).message}`] }));
      if (!f.held) failed++;
      console.log(`\n${f.held ? 'HELD  ' : 'FAILED'} ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
      for (const note of f.notes) console.log(`   ${note}`);
    }
  } finally {
    await service.close();
    drop();
  }
  console.log(failed ? `\n${failed} scenarios FAILED.` : '\nEvery scenario held.');
  return failed ? 1 : 0;
}

export { Service, scratch, Person, request, WORK } from './rehearse.ts';
export type { Ctx, Fault };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await rehearse(process.argv.slice(2)));
