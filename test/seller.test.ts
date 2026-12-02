import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { CrowSellerApp, readAnswer, stubSink, toBaseUnits, type OfferSink, type QuoteRequest } from '../src/seller.ts';
import { SlackApi } from '../src/slack.ts';
import { startStandIn, type StandIn } from './standin.ts';

type J = any;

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
    assert.match(ask.text, /Budget: up to 3\.00 tUSDC/);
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

  it('ignores mentions outside an open request thread', async () => {
    const app = new CrowSellerApp(api, stubSink, cfg);
    assert.equal(await app.handle(reply({ thread: '1.1' })), false);
    assert.equal(await app.handle(reply({ thread: undefined })), false);
    assert.equal(s.calls.length, 0);
  });
});
