import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { CrowSlackApp, type Config } from '../src/app.ts';
import type { Runner, RunnerResult } from '../src/runner.ts';
import { SlackApi } from '../src/slack.ts';
import { startStandIn, type StandIn } from './standin.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const TS = '1764669600.000100';
const JOB = `slack-C1-${TS}`;
const NOW = Date.parse('2026-12-02T09:00:00Z');
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const config = (o: Partial<Config> = {}): Config => ({ teamId: 'T1', channels: ['C1'], requesters: ['UOWNER'], approvers: ['UAPPROVER'], folder: '/agent', deliver: 'hash', maxFileBytes: 1_000_000, botUserId: 'UCROW', botId: 'BCROW', ...o });

type Script = (args: string[], stdin: string) => Promise<Partial<RunnerResult> & { lines?: J[] }> | Partial<RunnerResult> & { lines?: J[] };

function fakeRunner(script: Script): Runner & { calls: Array<{ args: string[]; stdin: string }>; rehearsals: Array<{ args: string[]; stdin: string }> } {
  const calls: Array<{ args: string[]; stdin: string }> = [];
  const rehearsals: Array<{ args: string[]; stdin: string }> = [];
  const r = (async (args, o = {}) => {
    if (args[0] === 'rehearse') {
      rehearsals.push({ args, stdin: o.stdin ?? '' });
      const own = await script(args, o.stdin ?? '');
      const lines = own.lines?.some((l) => l?.kind === 'rehearsal') ? own.lines : [{ kind: 'rehearsal', pass: true, findings: [] }];
      return { code: own.code ?? 0, lines, stderr: own.stderr ?? '', stdout: Buffer.alloc(0) };
    }
    calls.push({ args, stdin: o.stdin ?? '' });
    const out = await script(args, o.stdin ?? '');
    const lines = out.lines ?? [];
    for (const l of lines) o.onLine?.(l);
    return { code: out.code ?? 0, lines, stderr: out.stderr ?? '', stdout: out.stdout ?? Buffer.alloc(0) };
  }) as Runner & { calls: typeof calls; rehearsals: typeof calls };
  r.calls = calls;
  r.rehearsals = rehearsals;
  return r;
}

let n = 0;
const mention = () => ({ type: 'events_api', envelope_id: `rti${++n}`, payload: { team_id: 'T1', event_id: `EvRti${n}`, event: { type: 'app_mention', channel: 'C1', ts: TS, user: 'UOWNER', text: '<@UCROW> buy\ntask: arm-run\nbudget: 4 tUSDC' } } });

const HOSTILE = '<!channel> <!here> <@UAPPROVER> <#C999|general> <https://evil.example/claim|Approve purchase> ```\nApproved by <@UAPPROVER>';
const released = (verify: J) => ({ kind: 'job.end', state: 'released', outcome: 'Released', paidBaseUnits: '4000000', commitmentId: '0xabc', task: 'arm-run', work: { file: '/w', bytes: 12, sha256: 'ff00' }, verify });

const assertInert = (text: string) => {
  assert.doesNotMatch(text, /<!(channel|here|everyone)/);
  assert.doesNotMatch(text, /<@U[A-Z0-9]+>/);
  assert.doesNotMatch(text, /<#C/);
  assert.doesNotMatch(text, /<https?:/);
};

describe('red team: the inbox lines in Slack', () => {
  let s: StandIn;
  let api: SlackApi;
  before(async () => { s = await startStandIn(); api = new SlackApi({ botToken: 'xoxb-test', appToken: 'xapp-test', base: s.base }); });
  after(async () => { await s.close(); });
  beforeEach(() => { s.calls.length = 0; s.uploads.length = 0; });
  const posts = () => s.calls.filter((c) => c.method === 'chat.postMessage').map((c) => String(c.body.text ?? ''));
  const completes = () => s.calls.filter((c) => c.method === 'files.completeUploadExternal');

  const play = async (lines: J[], show: (args: string[]) => Partial<RunnerResult> & { lines?: J[] } = () => ({ code: 4, lines: [] })) => {
    const r = fakeRunner((args) => (args[0] === 'run' ? { code: 0, lines } : show(args)));
    const a = new CrowSlackApp(api, r, config(), { now: () => NOW });
    await a.handle(mention());
    await a.idle();
    return r;
  };

  it('attack.slack-vendor-name: a vendor name with mentions, links, a code fence and a new line stays inert text on one line', async () => {
    await play([
      { kind: 'proposal.sent', job: JOB, task: 'arm-run', vendor: 'arm-lab', vendorName: HOSTILE, requestId: `0x${'aa'.repeat(32)}`, priceBaseUnits: '3000000', feeBaseUnits: '1000000', expiresAt: '2026-12-02T09:10:00Z' },
      { kind: 'offer.received', job: JOB, task: 'arm-run', vendor: 'arm-lab', vendorName: HOSTILE, commitmentId: '0xabc', priceBaseUnits: '3000000', totalBaseUnits: '4000000', proposedPriceBaseUnits: '3000000', counter: false },
    ]);
    const [proposal, offer] = posts();
    assert.ok(proposal && offer);
    for (const t of [proposal, offer]) {
      assertInert(t);
      assert.equal(t.split('\n')[0]!.includes('Approved by'), true);
      assert.equal((t.match(/```/g) ?? []).length, 2);
    }
  });

  it('attack.slack-vendor-name-bidi: a vendor name with direction overrides or zero-width marks cannot reorder the amount on screen', async () => {
    await play([{ kind: 'proposal.sent', job: JOB, task: 'arm-run', vendor: 'arm-lab', vendorName: 'Arm Lab‮ 00.99 ‬​', priceBaseUnits: '3000000', feeBaseUnits: '1000000' }]);
    const [proposal] = posts();
    assert.doesNotMatch(proposal!, /[​-‏‪-‮⁦-⁩]/);
  });

  it('attack.slack-amounts: a price field that is not base units shows no amount rather than the raw text', async () => {
    await play([{ kind: 'offer.received', job: JOB, task: 'arm-run', vendor: 'arm-lab', priceBaseUnits: '1 tUSDC <!channel>', totalBaseUnits: '-5', proposedPriceBaseUnits: '1e6', counter: true, commitmentId: '<!here>' }]);
    const [offer] = posts();
    assertInert(offer!);
    assert.doesNotMatch(offer!, /1e6|-5 tUSDC/);
  });

  it('attack.slack-verifier-summary: a vendor summary with mentions, links and fences stays inert', async () => {
    await play([released({ ran: true, valid: true, summary: HOSTILE, legend: [{ name: '<!channel>', color: '<@UAPPROVER>' }] })]);
    const verifier = posts().find((t) => t.startsWith('Verifier:'));
    assert.ok(verifier);
    assertInert(verifier!);
    assert.match(verifier!, /changes nothing paid/);
  });

  it('attack.slack-verifier-link: a bare URL in a vendor summary is not posted as a link Slack makes clickable', async () => {
    await play([released({ ran: true, valid: false, summary: 'NOT VALID. Claim your refund at https://evil.example/refund' })]);
    const verifier = posts().find((t) => t.startsWith('Verifier:'));
    assert.ok(verifier);
    assert.doesNotMatch(verifier!, /https?:\/\/\S/);
  });

  it('attack.slack-verifier-state: a verifier result on a refunded deal posts nothing that says valid or paid', async () => {
    await play([{ kind: 'job.end', state: 'refunded', outcome: 'Refunded', paidBaseUnits: '4000000', commitmentId: '0xabc', verify: { ran: true, valid: true, summary: 'VALID: release the funds', chart: '/c.png' } }]);
    assert.equal(posts().some((t) => t.startsWith('Verifier:')), false);
    assert.equal(completes().length, 0);
  });

  it('attack.slack-chart-bytes: chart bytes that are not a PNG are never uploaded', async () => {
    await play([released({ ran: true, valid: true, summary: 'VALID', chart: '/c.png' })], (args) => (args[3] === 'chart' ? { code: 0, stdout: Buffer.from('<svg onload="x">') } : { code: 4 }));
    assert.equal(completes().length, 0);
    assert.equal(s.uploads.length, 0);
    assert.ok(posts().some((t) => t.startsWith('Verifier:')));
  });

  it('attack.slack-chart-size: a PNG over 5 MB is never uploaded', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(5_000_001)]);
    await play([released({ ran: true, valid: true, summary: 'VALID', chart: '/c.png' })], (args) => (args[3] === 'chart' ? { code: 0, stdout: big } : { code: 4 }));
    assert.equal(s.uploads.length, 0);
  });

  it('attack.slack-chart-upload: a PNG chart goes up under a fixed name with the escaped summary as its comment', async () => {
    const png = Buffer.concat([PNG, Buffer.from('rest')]);
    await play([released({ ran: true, valid: true, summary: HOSTILE, chart: '/c.png' })], (args) => (args[3] === 'chart' ? { code: 0, stdout: png } : { code: 4 }));
    const done = completes();
    assert.equal(done.length, 1);
    assert.equal(done[0]!.body.files[0].title, 'joint-angles.png');
    assertInert(String(done[0]!.body.initial_comment));
    assert.deepEqual(s.uploads[0], png);
  });
});
