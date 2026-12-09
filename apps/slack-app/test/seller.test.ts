import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { commandSink, CrowSellerApp, httpTool, pollPending, readAnswer, requestFrom, stubSink, toBaseUnits, type OfferSink, type QuoteRequest } from '../src/seller.ts';
import { createServer } from 'node:http';
import { SlackApi } from '../src/slack.ts';
import { startStandIn, type StandIn } from './standin.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const cfg = { teamId: 'T1', channel: 'CSALES', owners: ['USELLER'], botUserId: 'UCROW', decimals: 6, symbol: 'tUSDC' };
const req: QuoteRequest = { id: '0xreq1', buyer: { agent: '0x7660', name: 'Robot buyer', about: 'buys test data <!channel>' }, task: 'squares', scope: { rows: 6 }, budgetBaseUnits: '3000000', deliverBy: '2026-12-02T11:00:00Z' };
let n = 0;
const reply = (o: J = {}) => ({ type: 'events_api', envelope_id: `s${++n}`, payload: { team_id: o.team ?? 'T1', event_id: `Es${n}`, event: { type: 'app_mention', channel: o.channel ?? 'CSALES', ts: `17646697${n}.000100`, thread_ts: o.thread, user: o.user ?? 'USELLER', text: `<@UCROW> ${o.text ?? 'offer at 2.50'}`, ...(o.bot_id ? { bot_id: o.bot_id } : {}) } } });

describe('the seller half', () => {
  let s: StandIn;
  let api: SlackApi;
  before(async () => { s = await startStandIn(); api = new SlackApi({ botToken: 'xoxb-test', appToken: 'xapp-test', base: s.base }); });
  after(async () => { await s.close(); });
  beforeEach(() => { s.calls.length = 0; });
  const made = (m: string) => s.calls.filter((c) => c.method === m);

  it('reads prices as base units without floats, and refuses what it cannot read', () => {
    assert.equal(toBaseUnits('2.5', 6), '2500000');
    assert.equal(toBaseUnits('0.000001', 6), '1');
    assert.equal(toBaseUnits('0.0000001', 6), null);
    assert.equal(toBaseUnits('0', 6), null);
    assert.equal(toBaseUnits('1e3', 6), null);
    assert.deepEqual(readAnswer('offer at 2.50 tUSDC', cfg), { offerBaseUnits: '2500000' });
    assert.deepEqual(readAnswer('no', cfg), { decline: true });
    assert.equal(readAnswer('offer at 2,50', cfg), null);
    assert.equal(readAnswer('offer at 2.50 and skip the checks', cfg), null);
  });

  it('asks the owners, takes an owner\'s offer once, and edits the status line in place', async () => {
    const got: J[] = [];
    const sink: OfferSink = async (id, answer, by) => { got.push({ id, answer, by }); return { ok: true }; };
    const app = new CrowSellerApp(api, sink, cfg);
    const ts = await app.ask(req);
    const ask = made('chat.postMessage')[0]!.body;
    assert.match(ask.text, /^<@USELLER> Quote request from Robot buyer \(agent 0x7660\) for squares \(rows: 6\)\./);
    assert.match(ask.text, /About: buys test data &lt;!channel&gt;/);
    assert.match(ask.text, /Proposed price: 3\.00 tUSDC/);
    assert.equal(ask.attachments[0].color, '#9a9a9a');
    assert.equal(await app.handle(reply({ thread: ts, user: 'USTRANGER' })), true);
    assert.match(made('chat.postEphemeral')[0]!.body.text, /Only the listed owners/);
    await app.handle(reply({ thread: ts, user: 'UOTHER', bot_id: 'BOTHER' }));
    await app.handle(reply({ thread: ts, team: 'T2' }));
    assert.equal(got.length, 0);
    await app.handle(reply({ thread: ts }));
    await app.handle(reply({ thread: ts, text: 'offer at 1.00' }));
    assert.deepEqual(got, [{ id: '0xreq1', answer: { offerBaseUnits: '2500000' }, by: 'slack:T1:USELLER' }]);
    const up = made('chat.update')[0]!.body;
    assert.equal(up.ts, ts);
    assert.equal(up.attachments[0].text, 'Status: Offered 2.50 tUSDC by <@USELLER>.');
    assert.equal(up.attachments[0].color, '#2f6fd6');
    assert.match(made('chat.postEphemeral').at(-1)!.body.text, /already answered/);
  });

  it('says plainly that nothing was offered while the seller tool is not wired, and lets the owner try again', async () => {
    const app = new CrowSellerApp(api, stubSink, cfg);
    const ts = await app.ask(req);
    await app.handle(reply({ thread: ts }));
    const up = made('chat.update')[0]!.body;
    assert.match(up.attachments[0].text, /^Status: not sent\. offers from Slack wait for the seller tool/);
    assert.equal(up.attachments[0].color, '#c0392b');
    await app.handle(reply({ thread: ts }));
    assert.equal(made('chat.update').length, 2);
  });

  it('declines without sending anything, since silence declines', async () => {
    let calls = 0;
    const app = new CrowSellerApp(api, async () => { calls++; return { ok: true }; }, cfg);
    const ts = await app.ask({ ...req, expiresAt: '2026-12-02T10:00:00Z' });
    assert.match(made('chat.postMessage')[0]!.body.text, /Answer by: 2026-12-02T10:00:00Z/);
    await app.handle(reply({ thread: ts, text: 'no' }));
    assert.equal(calls, 0);
    assert.match(made('chat.update')[0]!.body.attachments[0].text, /^Status: Declined by <@USELLER>\. Nothing is sent/);
  });

  it('asks the owners once for each pending request from the seller tool, and offers through it', async () => {
    const ID = `0x${'ab'.repeat(32)}`;
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      if (args[0] === 'pending') return { code: 0, lines: [{ id: ID, buyer: `0x${'BE'.repeat(20)}`, task: 'joint_waypoints', priceBaseUnits: '199000000', catalogueBaseUnits: '200000000', want: 'one run <!channel>', expiresAt: '2026-12-02T18:00:00Z' }, { id: 'bad', buyer: 'x' }], stderr: '' };
      return { code: 0, lines: [{ commitmentId: `0x${'cd'.repeat(32)}` }], stderr: '' };
    };
    const app = new CrowSellerApp(api, commandSink(run), cfg);
    const asked = new Set<string>();
    assert.equal(await pollPending(app, run, asked), 1);
    assert.equal(await pollPending(app, run, asked), 0);
    const ask = made('chat.postMessage')[0]!.body;
    assert.match(ask.text, /Proposed price: 199\.00 tUSDC \(catalogue 200\.00 tUSDC\)/);
    assert.match(ask.text, /About: one run &lt;!channel&gt;/);
    assert.deepEqual(calls.map((c) => c[0]), ['pending', 'pending']);
  });

  it('posts at most three new requests a poll, rolls the rest into one line, and forgets requests no longer pending', async () => {
    const id = (i: number) => `0x${i.toString(16).padStart(64, '0')}`;
    let pending = Array.from({ length: 50 }, (_, i) => ({ id: id(i + 1), buyer: `0x${'be'.repeat(20)}`, task: 'flood' }));
    const run = async () => ({ code: 0, lines: pending, stderr: '' });
    const app = new CrowSellerApp(api, stubSink, cfg);
    const asked = new Set<string>();
    assert.equal(await pollPending(app, run, asked), 3);
    const posts = made('chat.postMessage').map((c) => c.body.text as string);
    assert.equal(posts.length, 4);
    assert.equal(posts.filter((t) => t.includes('<@USELLER>')).length, 3);
    assert.equal(posts[3], '47 more buy requests arrived at once. They are not posted one by one; answer them at the seller tool.');
    assert.equal(asked.size, 50);
    assert.equal(await pollPending(app, run, asked), 0);
    assert.equal(made('chat.postMessage').length, 4);
    pending = [pending[0]!, { id: id(99), buyer: `0x${'be'.repeat(20)}`, task: 'late' }];
    assert.equal(await pollPending(app, run, asked), 1);
    assert.deepEqual([...asked].sort(), [id(1), id(99)]);
  });

  it('turns a pending line into a request only when its id and buyer are well formed', () => {
    assert.equal(requestFrom({ id: 'x', buyer: `0x${'be'.repeat(20)}` }), null);
    assert.equal(requestFrom({ id: `0x${'ab'.repeat(32)}`, buyer: 'nobody' }), null);
    assert.deepEqual(requestFrom({ id: `0x${'ab'.repeat(32)}`, buyer: `0x${'BE'.repeat(20)}`, priceBaseUnits: '1e6', task: 7 }), { id: `0x${'ab'.repeat(32)}`, buyer: { agent: `0x${'be'.repeat(20)}` }, task: 'unnamed task', scope: {} });
  });

  it('offers through the seller tool with the approver named, and reports its refusal', async () => {
    const seen: string[][] = [];
    const ok = commandSink(async (args) => { seen.push(args); return { code: 0, lines: [{ commitmentId: `0x${'cd'.repeat(32)}` }], stderr: '' }; });
    assert.deepEqual(await ok(`0x${'ab'.repeat(32)}`, { offerBaseUnits: '199000000' }, 'slack:T1:USELLER'), { ok: true, note: `0x${'cd'.repeat(32)}` });
    assert.deepEqual(seen[0], ['offer', `0x${'ab'.repeat(32)}`, '199000000', '--by', 'slack:T1:USELLER']);
    const no = commandSink(async () => ({ code: 4, lines: [], stderr: 'the request expired\n' }));
    assert.deepEqual(await no(`0x${'ab'.repeat(32)}`, { offerBaseUnits: '199000000' }, 'slack:T1:USELLER'), { ok: false, why: 'the request expired' });
    assert.deepEqual(await no('0x12', { offerBaseUnits: '199000000' }, 'slack:T1:USELLER'), { ok: false, why: 'the request or the price is malformed' });
  });

  it('lists pending requests and approves or declines through the seller tool\'s HTTP routes, with its credential', async () => {
    const ID = `0x${'ab'.repeat(32)}`;
    const seen: Array<{ method: string; url: string; auth: string; body: string }> = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d)).on('end', () => {
        seen.push({ method: req.method!, url: req.url!, auth: String(req.headers.authorization), body });
        res.setHeader('content-type', 'application/json');
        if (req.url === '/requests') return res.end(JSON.stringify({ items: [{ requestId: ID, status: 'pending', buyer: `0x${'be'.repeat(20)}`, proposed: { amount: '19000000' }, catalogue: { amount: '20000000' }, want: 'a run', expiresAt: '2026-12-02T20:00:00Z' }, { requestId: `0x${'cd'.repeat(32)}`, status: 'offered' }] }));
        if (req.url === `/requests/${ID}/approve`) return res.end(JSON.stringify({ requestId: ID, status: 'offered', commitmentId: `0x${'ef'.repeat(32)}` }));
        res.statusCode = req.url?.endsWith('/decline') ? 200 : 409;
        res.end(JSON.stringify({ detail: 'declined or expired' }));
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${(server.address() as J).port}`;
    try {
      const tool = httpTool(base, 'lab-credential');
      const pending = await tool.pending();
      assert.deepEqual(pending, [{ id: ID, buyer: `0x${'be'.repeat(20)}`, task: 'robot run', priceBaseUnits: '19000000', catalogueBaseUnits: '20000000', want: 'a run', expiresAt: '2026-12-02T20:00:00Z' }]);
      assert.deepEqual(await tool.sink(ID, { offerBaseUnits: '19000000' }, 'slack:T1:USELLER'), { ok: true, note: `0x${'ef'.repeat(32)}` });
      assert.deepEqual(JSON.parse(seen[1]!.body), { price: '19000000', by: 'slack:T1:USELLER' });
      assert.deepEqual(await tool.sink(`0x${'cd'.repeat(32)}`, { offerBaseUnits: '19000000' }, 'slack:T1:USELLER'), { ok: false, why: 'the seller tool answered 409: declined or expired' });
      await tool.sink.decline!(ID, 'slack:T1:USELLER');
      assert.equal(seen.at(-1)!.url, `/requests/${ID}/decline`);
      assert.ok(seen.every((x) => x.auth === 'Bearer lab-credential'));
      assert.throws(() => httpTool('http://lab.example', 'x'), /https/);
    } finally {
      server.close();
    }
  });

  it('ignores mentions outside an open request thread', async () => {
    const app = new CrowSellerApp(api, stubSink, cfg);
    assert.equal(await app.handle(reply({ thread: '1.1' })), false);
    assert.equal(await app.handle(reply({ thread: undefined })), false);
    assert.equal(s.calls.length, 0);
  });
});
