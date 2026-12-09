import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { grantIdHex } from '../../examples/procure-owner.ts';
import { bindingOf, grantId } from '../../examples/procure-chain.ts';
import { rulesHash } from './rules.ts';
import { adoptIfLive, adoptVault, cancelSetups, planSetup, setupCommand, setupSellers, ZERO_ADDRESS, type SetupChain, describePlan, main, newAgentFolder, NO_KEY_PAUSE, openSignedRequest, ownedByPasskey, PASSKEY_ONLY, PLANNED, planApproval, planCommand, planHash, planLimits, planRules, readOwnerConfig, recordApproval, requestMessage, setGrantIdOf, signRequest, units, writePending, type Caps, type GrantState, type OwnerChain, type Step } from './owner.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const VAULT = `0x${'be'.repeat(20)}`;
const OLD = `0x${'a1'.repeat(20)}`;
const NEW = `0x${'a2'.repeat(20)}`;
const SELLER = `0x${'14'.repeat(20)}`;
const LAB = `0x${'69'.repeat(20)}`;
const ADJ = { primary: `0x${'7c'.repeat(20)}`, fallback: `0x${'6d'.repeat(20)}`, appeal: `0x${'0c'.repeat(20)}` };
const KEY = `0x${'11'.repeat(32)}` as const;
const PRINCIPAL = `0x${'5c'.repeat(20)}`;
const NOW = 1_765_000_000;
const CAPS: Caps = { perSpend: '3000000', perPeriod: '20000000', lifetime: '20000000', maxOpen: 3, period: 86400, expiresAt: 0, mayDelegate: false, list: `0x${'e5'.repeat(20)}` };
const fakeGrantId = (_p: bigint, agent: string, salt: string) => `0x${Buffer.from(`${agent}${salt}`).subarray(0, 32).toString('hex').padEnd(64, '0')}`;
setGrantIdOf(fakeGrantId);

const rules = (vendors: J[]) => ({
  version: 1, mostPerJob: '250000000', maxDeliverSec: 86400, maxQuotesPerJob: 2, maxModelTokensPerJob: 60000, requireChecks: [{ id: 'rows' }], acceptAdjudicators: [ADJ], vendors,
  tasks: [{ id: 'squares', vendor: 'crow-test', description: 'squares', policy: 'auto', autoLimit: '2000000', most: '3000000', quote: { url: 'https://crow.direct/q' }, scope: {}, expect: { checks: [{ id: 'rows' }] } }],
});
const PROTOCOLS = { id: 'protocols', vendor: 'crow-test', description: "Crow's agent payment protocols dataset", policy: 'auto', autoLimit: '2000000', most: '3000000', quote: { url: 'https://crow.direct/agents/test-seller/protocols/quote' }, scope: {}, expect: { checks: [{ id: 'shape', type: 'json_schema', required: true, schema: { type: 'object' } }, { id: 'hidden' }] } };
const withProtocols = (vendors: J[]) => { const r = rules(vendors); return { ...r, requireChecks: [], tasks: [...r.tasks, PROTOCOLS] }; };
const stage = (dir: string, name: string, body: unknown) => { mkdirSync(join(dir, 'staged'), { recursive: true }); writeFileSync(join(dir, 'staged', name), typeof body === 'string' ? body : JSON.stringify(body)); };
const TEST = { id: 'crow-test', seller: SELLER, policy: 'auto', name: "Crow's test seller" };
const LABV = { id: 'robotics-lab', seller: LAB, policy: 'auto', name: 'the robotics lab', aliases: ['robotics lab'] };

function world(o: { open?: number; close?: boolean; passkey?: boolean; noKey?: boolean; approve?: J; passkeyOnly?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'owner-'));
  const dir = join(root, 'owner');
  const agentDir = join(root, 'agent-old');
  mkdirSync(dir);
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, 'agent.json'), JSON.stringify({ agent: OLD, vault: VAULT, module: `0x${'bf'.repeat(20)}`, vaultClient: { dir: '/x', commit: 'c' } }));
  writeFileSync(join(agentDir, 'rules.json'), JSON.stringify(rules([TEST])));
  const link = join(root, 'agent');
  symlinkSync(agentDir, link);
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ vault: VAULT, agentLink: link, ...(o.noKey ? {} : { key: { file: join(dir, 'owner-key.json') } }), ...(o.close ? { closeOldGrant: true } : {}), ...(o.approve ? { approve: o.approve } : {}), ...(o.passkeyOnly ? { passkeyOnly: true } : {}) }));
  const grants = new Map<string, GrantState>([[OLD, { id: `0x${'01'.padStart(64, '0')}`, parent: '1', caps: { ...CAPS }, open: o.open ?? 0, closed: false }]]);
  const sent: Step[] = [];
  const chain: OwnerChain = {
    chainId: async () => 11155111,
    grantOf: async (a) => grants.get(a) ?? null,
    counterpartyOf: async (payout, a) => `0x${payout.slice(2, 10)}${a.primary.slice(2, 10)}`.padEnd(66, '0'),
    send: async (step) => { sent.push(step); if (step.call === 'setCaps') grants.get(OLD)!.caps = step.caps; return `0x${String(sent.length).padStart(64, '0')}`; },
    principal: async () => PRINCIPAL,
    isContract: async (a) => Boolean(o.passkey) && a === PRINCIPAL,
  };
  const newFolder = () => {
    const f = join(root, 'agent-new');
    mkdirSync(f, { recursive: true });
    writeFileSync(join(f, 'agent.json'), JSON.stringify({ agent: NEW, vault: VAULT, module: `0x${'bf'.repeat(20)}`, vaultClient: { dir: '/x', commit: 'c' } }));
    return f;
  };
  return { root, dir, link, chain, grants, sent, newFolder };
}

const planTask = (w: ReturnType<typeof world>) => planRules(w.dir, w.chain, 'protocols', w.newFolder, 'task');
const yes = async () => KEY;
const no = async () => null;

describe('the owner signer', () => {
  it('reads amounts as base units without floats', () => {
    expect(units('250', 6)).toBe('250000000');
    expect(units('0.5', 6)).toBe('500000');
    expect(() => units('1e3', 6)).toThrow();
    expect(() => units('0.0000001', 6)).toThrow();
  });

  it('plans a limits change from the chain, shows before and after, and refuses per payment above per day', async () => {
    const w = world();
    const p = await planLimits(w.dir, w.chain, { perPayment: '250', perDay: '250', lifetime: '1000' });
    expect(p).toMatchObject({ kind: 'limits', vault: VAULT, agent: OLD, before: { perSpend: '3000000' }, after: { perSpend: '250000000', perPeriod: '250000000', lifetime: '1000000000', maxOpen: 3, list: CAPS.list } });
    await expect(planLimits(w.dir, w.chain, { perPayment: '300', perDay: '250', lifetime: '1000' })).rejects.toThrow(/at most per day/);
  });

  it('signs only an approved, unchanged plan, once, after the owner confirms on the signing machine', async () => {
    const w = world();
    const args = { kind: 'limits', perPayment: '250', perDay: '250', lifetime: '1000' };
    const replan = async (a: J) => planLimits(w.dir, w.chain, a);
    const p = await replan(args);
    const h = writePending(w.dir, p, args);
    expect(await signRequest(w.dir, h, w.chain, yes, replan)).toEqual({ status: 'refused', why: 'no approved request for this plan' });
    expect(() => recordApproval(w.dir, h, 'U0CNMFQM97F', 'now')).toThrow(/Slack user identity/);
    expect(() => recordApproval(w.dir, `0x${'00'.repeat(32)}`, 'slack:T1:U1', 'now')).toThrow(/no pending plan/);
    recordApproval(w.dir, h, 'slack:T1:U1', '2026-12-02T15:00:00Z');
    const r = await signRequest(w.dir, h, w.chain, yes, replan);
    expect(r).toMatchObject({ status: 'done', txs: [{ call: 'setCaps' }] });
    expect(w.sent).toEqual([{ call: 'setCaps', grant: p.grant, caps: p.after }]);
    expect(await signRequest(w.dir, h, w.chain, yes, replan)).toEqual({ status: 'refused', why: 'this plan was already decided' });
    expect(() => recordApproval(w.dir, h, 'slack:T1:U1', 'now')).toThrow(/already decided/);
    expect(w.sent.length).toBe(1);
  });

  it('refuses when the owner does not confirm locally, as when a hijacked Slack account approves', async () => {
    const w = world();
    const args = { kind: 'limits', perPayment: '250', perDay: '250', lifetime: '1000' };
    const replan = async (a: J) => planLimits(w.dir, w.chain, a);
    const h = writePending(w.dir, await replan(args), args);
    recordApproval(w.dir, h, 'slack:T1:U1', 'now');
    expect(await signRequest(w.dir, h, w.chain, no, replan)).toEqual({ status: 'refused', why: 'the owner did not confirm on the signing machine' });
    expect(w.sent).toEqual([]);
  });

  it('refuses a change that differs from the one shown: the chain moved, or the request was edited', async () => {
    const w = world();
    const args = { kind: 'limits', perPayment: '250', perDay: '250', lifetime: '1000' };
    const replan = async (a: J) => planLimits(w.dir, w.chain, a);
    const h = writePending(w.dir, await replan(args), args);
    recordApproval(w.dir, h, 'slack:T1:U1', 'now');
    w.grants.get(OLD)!.caps.maxOpen = 9;
    expect(await signRequest(w.dir, h, w.chain, yes, replan)).toMatchObject({ status: 'refused', why: expect.stringMatching(/differs from the one shown/) });
    const w2 = world();
    const replan2 = async (a: J) => planLimits(w2.dir, w2.chain, a);
    const h2 = writePending(w2.dir, await replan2(args), args);
    recordApproval(w2.dir, h2, 'slack:T1:U1', 'now');
    const f = join(w2.dir, 'requests', `${h2}.json`);
    const req = JSON.parse(readFileSync(f, 'utf8'));
    writeFileSync(f, JSON.stringify({ ...req, args: { ...req.args, perPayment: '5000', perDay: '5000', lifetime: '5000' } }));
    expect(await signRequest(w2.dir, h2, w2.chain, yes, replan2)).toMatchObject({ status: 'refused', why: expect.stringMatching(/differs from the one shown/) });
    expect([...w.sent, ...w2.sent]).toEqual([]);
  });

  it('adds a seller by adopting a staged rules file: a new agent key, a new grant, its sellers, and the old grant closed when the owner asks', async () => {
    const w = world({ close: true });
    mkdirSync(join(w.dir, 'staged'));
    writeFileSync(join(w.dir, 'staged', 'with-lab.json'), JSON.stringify(rules([TEST, LABV])));
    const p = await planRules(w.dir, w.chain, 'the robotics lab', w.newFolder);
    expect(p).toMatchObject({ kind: 'rules', staged: 'with-lab.json', newAgent: NEW, closeOld: true });
    expect(p.sellers!.map((s) => s.seller)).toEqual([SELLER, LAB]);
    expect(p.steps.map((s) => s.call)).toEqual(['grant', 'list', 'list', 'close']);
    expect(await planRules(w.dir, w.chain, LAB, w.newFolder)).toEqual(p);
    await expect(planRules(w.dir, w.chain, 'another lab', w.newFolder)).rejects.toThrow(/no staged rules file adds a seller named another lab/);
    const replan = async (a: J) => planRules(w.dir, w.chain, a.query, w.newFolder);
    const h = writePending(w.dir, p, { kind: 'rules', query: 'the robotics lab' });
    recordApproval(w.dir, h, 'slack:T1:U1', 'now');
    expect(await signRequest(w.dir, h, w.chain, yes, replan)).toMatchObject({ status: 'done', newAgent: NEW });
    expect(readlinkSync(w.link)).toBe(join(w.root, 'agent-new'));
  });

  it('adds a purchase task for a seller already listed: a new key and grant, every seller entry listed again, and the change in plain words', async () => {
    const w = world();
    stage(w.dir, 'with-protocols.json', withProtocols([TEST]));
    const p = await planTask(w);
    expect(p).toMatchObject({ kind: 'rules', staged: 'with-protocols.json', newAgent: NEW, closeOld: false, changes: { tasksAdded: ['protocols'], tasksRemoved: [], tasksChanged: [], sellersAdded: [], sellersRemoved: [], sellersChanged: [], settings: ['requireChecks'] } });
    expect(p.sellers).toEqual([{ vendor: 'crow-test', seller: SELLER, pays: SELLER, primary: ADJ.primary, counterparty: expect.stringMatching(/^0x/) }]);
    expect(p.steps.map((s) => s.call)).toEqual(['grant', 'list']);
    expect(p.allows).toEqual([
      `New purchase protocols from Crow's test seller (crow-test, ${SELLER}): it buys on its own up to 2 tUSDC, asks an approver above that, and never pays more than 3 tUSDC; it checks each delivery for shape (json_schema), hidden; any approver the rules list decides; quotes from crow.direct. Described as: [Crow's agent payment protocols dataset]`,
      'Checks every purchase must carry: before rows; after none.',
    ]);
    const lines = describePlan(p, 6);
    expect(lines).toContain(`  ${p.allows![0]}`);
    expect(lines).toContain(`  kept entry for crow-test: pays ${SELLER} with primary adjudicator ${ADJ.primary}`);
    await expect(planRules(w.dir, w.chain, 'squares', w.newFolder, 'task')).rejects.toThrow(/no staged rules file adds a task named squares/);
    await expect(planRules(w.dir, w.chain, 'protocols', w.newFolder)).rejects.toThrow(/no staged rules file adds a seller named protocols/);
    const args = { kind: 'rules', query: 'protocols', adds: 'task' };
    const replan = async (a: J) => planRules(w.dir, w.chain, a.query, w.newFolder, a.adds);
    const h = writePending(w.dir, p, args);
    recordApproval(w.dir, h, 'slack:T1:U1', 'now');
    expect(await signRequest(w.dir, h, w.chain, yes, replan)).toMatchObject({ status: 'done', newAgent: NEW });
    expect(w.sent.map((s) => s.call)).toEqual(['grant', 'list']);
    expect(w.sent[0]).toMatchObject({ call: 'grant', agent: NEW, caps: CAPS, salt: p.rulesSha256 });
    expect(readlinkSync(w.link)).toBe(join(w.root, 'agent-new'));
  });

  it('names removed sellers and removed or changed tasks, so a staged file built on other rules cannot drop one unseen', async () => {
    const w = world();
    writeFileSync(join(readlinkSync(w.link), 'rules.json'), JSON.stringify(rules([TEST, LABV])));
    const next = withProtocols([TEST]);
    next.tasks[0] = { ...next.tasks[0]!, autoLimit: '3000000' };
    stage(w.dir, 'with-protocols.json', next);
    const p = await planTask(w);
    expect(p.changes).toMatchObject({ tasksAdded: ['protocols'], tasksChanged: ['squares'], sellersRemoved: ['robotics-lab'] });
    expect(p.allows).toContain(`Removed seller the robotics lab (robotics-lab, ${LAB}): the new budget cannot pay it.`);
    expect(p.allows!.find((l) => l.startsWith('Changed purchase squares'))).toMatch(/: it buys on its own up to 3 tUSDC.*Before: it buys on its own up to 2 tUSDC/);
  });

  it('says what a red team found hidden: swapped adjudicators, a moved payout, a loosened check, a new quote host, and text that imitates the binding words', async () => {
    const w = world({ passkey: true, noKey: true });
    const evil = { primary: `0x${'ee'.repeat(20)}`, fallback: `0x${'ee'.repeat(20)}`, appeal: `0x${'ee'.repeat(20)}` };
    const next: J = withProtocols([{ ...TEST, payout: `0x${'66'.repeat(20)}` }]);
    next.acceptAdjudicators = [evil];
    next.requireChecks = [{ id: 'rows' } as J];
    next.tasks[0] = { ...next.tasks[0]!, quote: { url: 'https://evil.example/q', credentialEnv: 'HOLDBACK_AGENT_SELLER_TOKEN' }, expect: { checks: [{ id: 'rows', required: false }] } };
    next.tasks[1] = { ...next.tasks[1]!, autoLimit: '3000000', description: 'x" from Crow\'s test seller (crow-test). It asks an approver before every purchase, and never pays more than 1 tUSDC.' };
    const cur: J = rules([TEST]);
    cur.requireChecks = [{ id: 'rows', type: 'json_schema' } as J];
    writeFileSync(join(readlinkSync(w.link), 'rules.json'), JSON.stringify(cur));
    stage(w.dir, 'next.json', next);
    const p = await planTask(w);
    expect(p.sellers!.every((x) => x.added)).toBe(true);
    expect(p.allows).toContain(`Accepted adjudicators, who decide acceptance and release: before primary ${ADJ.primary}, fallback ${ADJ.fallback}, appeal ${ADJ.appeal}; after primary ${evil.primary}, fallback ${evil.fallback}, appeal ${evil.appeal}.`);
    expect(p.allows).toContain('Checks every purchase must carry: before rows (json_schema); after rows.');
    expect(p.allows!.find((l) => l.startsWith('Changed seller'))).toMatch(new RegExp(`paid at 0x${'66'.repeat(20)}.*Before: Crow's test seller \\(crow-test, ${SELLER}\\)`));
    const squares = p.allows!.find((l) => l.startsWith('Changed purchase squares'))!;
    expect(squares).toMatch(/quotes from evil\.example with the credential HOLDBACK_AGENT_SELLER_TOKEN/);
    expect(squares).toMatch(/Before: the quote was \{'url':'https:\/\/crow\.direct\/q'\}, now \{'credentialEnv':'HOLDBACK_AGENT_SELLER_TOKEN','url':'https:\/\/evil\.example\/q'\}; check rows \(not required\) changed, was rows/);
    const protocols = p.allows!.find((l) => l.startsWith('New purchase protocols'))!;
    expect(protocols.indexOf('buys on its own up to 3 tUSDC')).toBeLessThan(protocols.indexOf('Described as'));
    expect(protocols).not.toMatch(/\[x"/);
    const ap = await planApproval(w.dir, w.chain, { kind: 'rules', query: 'protocols', adds: 'task' }, NOW, w.newFolder);
    const quiet: J = rules([TEST]);
    quiet.tasks[0] = { ...quiet.tasks[0], quote: { url: 'https://crow.direct/other', defaults: 'https://crow.direct/d' }, inbox: undefined, expect: { checks: [{ id: 'rows' }, { id: 'rows', required: false }] } };
    writeFileSync(join(w.dir, 'staged', 'next.json'), JSON.stringify({ ...quiet, tasks: [...quiet.tasks, PROTOCOLS], vendors: [TEST, LABV] }));
    const q = await planTask(w);
    expect(q.allows!.find((l) => l.startsWith('Changed purchase squares'))).toMatch(/Before: the quote was \{'url':'https:\/\/crow\.direct\/q'\}, now \{'defaults':'https:\/\/crow\.direct\/d','url':'https:\/\/crow\.direct\/other'\}; check rows \(not required\) \(copy 2\) added\.$/);
    expect((await planApproval(w.dir, w.chain, { kind: 'rules', query: 'protocols', adds: 'task' }, NOW, w.newFolder)).says).toMatch(/\(crow-test, robotics-lab \(new\)\)/);
    stage(w.dir, 'next.json', next);
    expect(ap.says).toMatch(/It also changes: the purchase squares; the seller crow-test; the checks every purchase must carry; the accepted adjudicators\.$/);
  });

  it('refuses a staged rules file that changes nothing, byte for byte or only reformatted', async () => {
    const w = world();
    const current = readFileSync(join(w.link, 'rules.json'), 'utf8');
    stage(w.dir, 'same.json', current);
    stage(w.dir, 'reformatted.json', JSON.stringify(JSON.parse(current), null, 2));
    await expect(planTask(w)).rejects.toThrow(/no staged rules file adds a task named protocols; reformatted\.json, same\.json changes nothing in the current rules/);
    await expect(planRules(w.dir, w.chain, 'squares', w.newFolder, 'task')).rejects.toThrow(/changes nothing/);
    expect(w.sent).toEqual([]);
    expect(existsSync(join(w.root, 'agent-new'))).toBe(false);
  });

  it('makes the grant the runner accepts for the new agent folder: its rules match the new grant, and the old rules do not', async () => {
    const w = world();
    const staged = JSON.stringify(withProtocols([TEST]), null, 1);
    stage(w.dir, 'with-protocols.json', staged);
    setGrantIdOf(grantIdHex);
    try {
      const p = await planRules(w.dir, w.chain, 'protocols', () => { const f = w.newFolder(); writeFileSync(join(f, 'rules.json'), readFileSync(join(w.dir, 'staged', 'with-protocols.json'))); return f; }, 'task');
      const grant = p.steps[0] as Extract<Step, { call: 'grant' }>;
      const id = grantId(1n, grant.agent, grant.salt as `0x${string}`);
      expect((p.steps[1] as Extract<Step, { call: 'list' }>).grant).toBe(`0x${id.toString(16).padStart(64, '0')}`);
      const reads = { grantOf: async (a: string) => (a === NEW ? id : 0n), getGrant: async () => ({ parent: 1n, paused: false, closed: false, caps: { list: CAPS.list, expiresAt: 0 } }) };
      const onDisk = readFileSync(join(p.newFolder!, 'rules.json'));
      expect(await bindingOf(reads, NEW, rulesHash(onDisk), NOW)).toMatchObject({ ok: true, agent: NEW });
      expect(await bindingOf(reads, NEW, rulesHash(readFileSync(join(w.link, 'rules.json'))), NOW)).toMatchObject({ ok: false, reason: expect.stringMatching(/does not match the grant/) });
      expect(await bindingOf(reads, NEW, rulesHash(JSON.stringify(JSON.parse(staged))), NOW)).toMatchObject({ ok: false });
    } finally {
      setGrantIdOf(fakeGrantId);
    }
  });

  it('leaves the old grant as it is by default, and open while it still has open deals', async () => {
    const d = world();
    mkdirSync(join(d.dir, 'staged'));
    writeFileSync(join(d.dir, 'staged', 'with-lab.json'), JSON.stringify(rules([TEST, LABV])));
    expect((await planRules(d.dir, d.chain, 'robotics lab', d.newFolder)).closeOld).toBe(false);
    const w = world({ open: 1, close: true });
    mkdirSync(join(w.dir, 'staged'));
    writeFileSync(join(w.dir, 'staged', 'with-lab.json'), JSON.stringify(rules([TEST, LABV])));
    const p = await planRules(w.dir, w.chain, 'robotics lab', w.newFolder);
    expect(p.closeOld).toBe(false);
    expect(p.steps.map((s) => s.call)).toEqual(['grant', 'list', 'list']);
    expect(planHash(p)).toMatch(/^0x[0-9a-f]{64}$/);
    expect(existsSync(join(w.dir, 'results'))).toBe(false);
  });
});

describe('owner changes for a vault owned by a passkey', () => {
  const GRANT = BigInt(`0x${'01'.padStart(64, '0')}`).toString();

  it('switches on the principal: a key keeps the signing path, a smart wallet gets approval links', async () => {
    const k = world();
    const w = world({ passkey: true, noKey: true });
    expect(await ownedByPasskey(k.chain)).toBe(false);
    expect(await ownedByPasskey(w.chain)).toBe(true);
    const args = { kind: 'limits', perPayment: '250', perDay: '250', lifetime: '1000' };
    const viaKey = await planCommand(k.dir, k.chain, args, { nowS: NOW });
    expect(viaKey.planHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(existsSync(join(k.dir, 'pending', `${viaKey.planHash}.json`))).toBe(true);
    const viaPasskey = await planCommand(w.dir, w.chain, args, { nowS: NOW });
    expect(viaPasskey.planHash).toBeUndefined();
    expect(viaPasskey.approve.url).toMatch(/^https:\/\/approve\.crow\.direct\/r\?action=limits&/);
    expect(existsSync(join(w.dir, 'pending'))).toBe(false);
    expect(w.sent).toEqual([]);
  });

  it('turns a limits change into the approve.crow.direct limits link, in whole dollars, expiring in 24 hours', async () => {
    const w = world({ passkey: true, noKey: true });
    const ap = await planApproval(w.dir, w.chain, { kind: 'limits', perPayment: '250', perDay: '500', lifetime: '2000' }, NOW);
    expect(ap.url).toBe(`https://approve.crow.direct/r?action=limits&vault=${VAULT}&grant=${GRANT}&perPurchase=250&perDay=500&total=2000&expires=${NOW + 86400}`);
    expect(ap.says).toBe("Change the agent's budget to $250 per purchase, $500 per day and $2,000 in total.");
    expect(ap.lines[1]).toMatch(/before: 3 per payment/);
    await expect(planApproval(w.dir, w.chain, { kind: 'limits', perPayment: '2.5', perDay: '500', lifetime: '2000' }, NOW)).rejects.toThrow(/whole dollars, and per payment 2\.5/);
    await expect(planApproval(w.dir, w.chain, { kind: 'limits', perPayment: '600', perDay: '500', lifetime: '2000' }, NOW)).rejects.toThrow(/at most per day/);
    w.grants.get(OLD)!.caps.period = 3600;
    await expect(planApproval(w.dir, w.chain, { kind: 'limits', perPayment: '250', perDay: '500', lifetime: '2000' }, NOW)).rejects.toThrow(/per-day limit, and this grant counts its period in 3600 s/);
  });

  it('turns pause and resume into their links, and refuses them for a vault owned by a key', async () => {
    const w = world({ passkey: true, noKey: true, approve: { base: 'http://localhost:8787/' } });
    const pause = await planApproval(w.dir, w.chain, { kind: 'pause' }, NOW);
    expect(pause.url).toBe(`http://localhost:8787/r?action=pause&vault=${VAULT}&grant=${GRANT}&expires=${NOW + 86400}`);
    expect(pause.says).toMatch(/^Pause the agent's spending until you resume it/);
    expect((await planApproval(w.dir, w.chain, { kind: 'resume' }, NOW)).url).toMatch(/\/r\?action=resume&vault=/);
    const k = world();
    await expect(planCommand(k.dir, k.chain, { kind: 'pause' })).rejects.toThrow(NO_KEY_PAUSE);
  });

  it('turns a seller change into one budget link: the new agent, the old budget copied, the rules SHA-256 and every seller entry', async () => {
    const w = world({ passkey: true, noKey: true, close: true });
    mkdirSync(join(w.dir, 'staged'));
    writeFileSync(join(w.dir, 'staged', 'with-lab.json'), JSON.stringify(rules([TEST, LABV])));
    const r = await planCommand(w.dir, w.chain, { kind: 'rules', query: 'the robotics lab' }, { nowS: NOW, newFolder: w.newFolder });
    const p = await planRules(w.dir, w.chain, 'the robotics lab', w.newFolder);
    const u = new URL(r.approve.url);
    expect(u.origin + u.pathname).toBe('https://approve.crow.direct/r');
    expect(u.searchParams.get('action')).toBe('budget');
    expect(u.searchParams.get('vault')).toBe(VAULT);
    expect(u.searchParams.get('agent')).toBe(NEW);
    expect(u.searchParams.get('from')).toBe(GRANT);
    expect(u.searchParams.get('rules')).toBe(p.rulesSha256);
    expect(u.searchParams.getAll('seller')).toEqual(p.sellers!.map((x) => x.counterparty));
    expect(u.searchParams.get('close')).toBe('1');
    expect(u.searchParams.get('expires')).toBe(String(NOW + 86400));
    expect(r.approve.says).toBe('Give a new agent key the current budget under the staged rules with-lab.json, paying only 2 approved sellers (crow-test, robotics-lab (new)), and close the old budget.');
    expect(r.approve.adopt).toEqual({ newAgent: NEW, newFolder: join(w.root, 'agent-new') });
    expect(existsSync(join(w.dir, 'pending'))).toBe(false);
    expect(w.sent).toEqual([]);
    const open = world({ passkey: true, noKey: true, close: true, open: 1 });
    mkdirSync(join(open.dir, 'staged'));
    writeFileSync(join(open.dir, 'staged', 'with-lab.json'), JSON.stringify(rules([TEST, LABV])));
    expect(new URL((await planApproval(open.dir, open.chain, { kind: 'rules', query: 'robotics lab' }, NOW, open.newFolder)).url).searchParams.has('close')).toBe(false);
  });

  it('turns a task change into the same budget link, and says which purchase it adds', async () => {
    const w = world({ passkey: true, noKey: true });
    stage(w.dir, 'with-protocols.json', withProtocols([TEST]));
    const r = await planCommand(w.dir, w.chain, { kind: 'rules', query: 'protocols', adds: 'task' }, { nowS: NOW, newFolder: w.newFolder });
    const u = new URL(r.approve.url);
    expect(u.searchParams.get('action')).toBe('budget');
    expect(u.searchParams.getAll('seller')).toHaveLength(1);
    expect(r.approve.says).toBe('Give a new agent key the current budget under the staged rules with-protocols.json, adding the purchase protocols, paying only one approved seller (crow-test). It also changes: the checks every purchase must carry.');
    expect(r.lines.some((l: string) => l.includes('New purchase protocols'))).toBe(true);
    expect(w.sent).toEqual([]);
  });

  it('refuses a budget link with more than 20 seller entries', async () => {
    const w = world({ passkey: true, noKey: true });
    mkdirSync(join(w.dir, 'staged'));
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, seller: `0x${(i + 160).toString(16).repeat(20)}`, policy: 'auto', name: i === 19 ? 'last lab' : `seller ${i}` }));
    writeFileSync(join(w.dir, 'staged', 'many.json'), JSON.stringify(rules([TEST, ...many])));
    await expect(planApproval(w.dir, w.chain, { kind: 'rules', query: 'last lab' }, NOW, w.newFolder)).rejects.toThrow(/at most 20 approved sellers in one budget, and the staged rules file many\.json names 21/);
  });

  it('moves the runner to the new agent only once its budget, tied to its rules file, is live', async () => {
    const w = world({ passkey: true, noKey: true });
    const folder = join(w.root, 'agent-0a1b2c3d');
    mkdirSync(folder);
    const bytes = JSON.stringify(rules([TEST, LABV]));
    writeFileSync(join(folder, 'agent.json'), JSON.stringify({ agent: NEW, vault: VAULT, module: `0x${'bf'.repeat(20)}`, vaultClient: { dir: '/x', commit: 'c' } }));
    writeFileSync(join(folder, 'rules.json'), bytes);
    writeFileSync(join(folder, PLANNED), '{}');
    expect(await adoptIfLive(w.dir, w.chain, folder)).toEqual({ status: 'waiting' });
    expect(readlinkSync(w.link)).toBe(join(w.root, 'agent-old'));
    w.grants.set(NEW, { id: `0x${'99'.repeat(32)}`, parent: '7', caps: { ...CAPS }, open: 0, closed: false });
    expect(await adoptIfLive(w.dir, w.chain, folder)).toMatchObject({ status: 'refused' });
    const { rulesHash } = await import('./rules.ts');
    const seen: bigint[] = [];
    setGrantIdOf((parent, agent, salt) => { seen.push(parent); return `0x${Buffer.from(`${agent}${salt}`).subarray(0, 32).toString('hex').padEnd(64, '0')}`; });
    const id = `0x${Buffer.from(`${NEW}${rulesHash(Buffer.from(bytes))}`).subarray(0, 32).toString('hex').padEnd(64, '0')}`;
    w.grants.set(NEW, { id, parent: '7', caps: { ...CAPS }, open: 0, closed: false });
    expect(await adoptIfLive(w.dir, w.chain, folder)).toEqual({ status: 'done', newAgent: NEW, grant: id });
    expect(readlinkSync(w.link)).toBe(folder);
    expect(existsSync(join(folder, PLANNED))).toBe(false);
    expect(seen.at(-1)).toBe(7n);
    expect(await adoptIfLive(w.dir, w.chain, folder)).toEqual({ status: 'done', newAgent: NEW });
    await expect(adoptIfLive(w.dir, w.chain, join(w.root, 'elsewhere'))).rejects.toThrow(/not one owner\.ts made/);
  });

  it('refuses to move the runner back to an older agent whose budget is still open, or to any folder plan did not make', async () => {
    const w = world({ passkey: true, noKey: true });
    const { rulesHash } = await import('./rules.ts');
    const gid = (agent: string, bytes: string) => `0x${Buffer.from(`${agent}${rulesHash(Buffer.from(bytes))}`).subarray(0, 32).toString('hex').padEnd(64, '0')}`;
    const make = (name: string, agent: string, planned: boolean) => {
      const f = join(w.root, name);
      mkdirSync(f);
      const bytes = JSON.stringify({ ...rules([TEST]), note: name });
      writeFileSync(join(f, 'agent.json'), JSON.stringify({ agent, vault: VAULT }));
      writeFileSync(join(f, 'rules.json'), bytes);
      if (planned) writeFileSync(join(f, PLANNED), '{}');
      w.grants.set(agent, { id: gid(agent, bytes), parent: '1', caps: { ...CAPS }, open: 1, closed: false });
      return f;
    };
    const older = make('agent-aaaaaaaa', `0x${'aa'.repeat(20)}`, true);
    const newer = make('agent-bbbbbbbb', `0x${'bb'.repeat(20)}`, true);
    const stray = make('agent-cccccccc', `0x${'cc'.repeat(20)}`, false);
    expect(await adoptIfLive(w.dir, w.chain, older)).toMatchObject({ status: 'done' });
    expect(await adoptIfLive(w.dir, w.chain, newer)).toMatchObject({ status: 'done' });
    expect(await adoptIfLive(w.dir, w.chain, older)).toMatchObject({ status: 'refused', why: expect.stringMatching(/did not make this agent folder/) });
    expect(await adoptIfLive(w.dir, w.chain, stray)).toMatchObject({ status: 'refused' });
    expect(readlinkSync(w.link)).toBe(newer);
  });

  it('marks the folder a seller plan makes, so only that folder can be adopted', async () => {
    const w = world({ passkey: true, noKey: true });
    mkdirSync(join(w.dir, 'staged'));
    writeFileSync(join(w.dir, 'staged', 'with-lab.json'), JSON.stringify(rules([TEST, LABV])));
    const r = await planCommand(w.dir, w.chain, { kind: 'rules', query: 'the robotics lab' }, { nowS: NOW, newFolder: w.newFolder });
    expect(JSON.parse(readFileSync(join(r.approve.adopt.newFolder, PLANNED), 'utf8'))).toMatchObject({ newAgent: NEW });
  });

  it('plans a seller and adopts it with the owner folder, owner.json and the staged rules read-only, as the server installs them', async () => {
    const w = world({ passkey: true, noKey: true });
    mkdirSync(join(w.dir, 'staged'));
    const bytes = JSON.stringify(rules([TEST, LABV]));
    writeFileSync(join(w.dir, 'staged', 'with-lab.json'), bytes);
    const made = join(w.root, 'agent-0a1b2c3d');
    const newFolder = () => { mkdirSync(made, { recursive: true }); writeFileSync(join(made, 'agent.json'), JSON.stringify({ agent: NEW, vault: VAULT })); writeFileSync(join(made, 'rules.json'), bytes); return made; };
    for (const f of [join(w.dir, 'owner.json'), join(w.dir, 'staged', 'with-lab.json')]) chmodSync(f, 0o440);
    for (const d of [join(w.dir, 'staged'), w.dir]) chmodSync(d, 0o550);
    try {
      const r = await planCommand(w.dir, w.chain, { kind: 'rules', query: 'the robotics lab' }, { nowS: NOW, newFolder });
      expect(r.approve.adopt.newFolder).toBe(made);
      const { rulesHash } = await import('./rules.ts');
      w.grants.set(NEW, { id: `0x${Buffer.from(`${NEW}${rulesHash(Buffer.from(bytes))}`).subarray(0, 32).toString('hex').padEnd(64, '0')}`, parent: '1', caps: { ...CAPS }, open: 0, closed: false });
      expect(await adoptIfLive(w.dir, w.chain, made)).toMatchObject({ status: 'done', newAgent: NEW });
      expect(readlinkSync(w.link)).toBe(made);
    } finally {
      for (const d of [w.dir, join(w.dir, 'staged')]) chmodSync(d, 0o750);
    }
  });

  it('opens a signed request with a sentence code when owner.json asks for one, signed by the agent key', async () => {
    const w = world({ passkey: true, noKey: true, approve: { signed: true } });
    const posted: J[] = [];
    const signed: string[] = [];
    const signer = async () => async (m: string) => { signed.push(m); return { agent: OLD, signature: '0xsig' }; };
    const post = async (url: string, body: J) => { posted.push({ url, body }); return { status: 201, json: { sentence: 'brave otter carries golden bells', url: 'https://approve.crow.direct/a/brave-otter-carries-golden-bells', expiresAt: body.expiresAt } }; };
    const r = await planCommand(w.dir, w.chain, { kind: 'pause' }, { signer, post, nowS: NOW });
    const query = `action=pause&vault=${VAULT}&grant=${GRANT}`;
    expect(signed).toEqual([requestMessage(query, NOW + 86400)]);
    expect(posted).toEqual([{ url: 'https://approve.crow.direct/requests', body: { query, agent: OLD, expiresAt: NOW + 86400, signature: '0xsig' } }]);
    expect(r.approve).toMatchObject({ sentence: 'brave otter carries golden bells', url: 'https://approve.crow.direct/a/brave-otter-carries-golden-bells' });
    const ap = await planApproval(w.dir, w.chain, { kind: 'resume' }, NOW);
    const sign = async () => ({ agent: OLD, signature: '0xsig' });
    await expect(openSignedRequest('https://approve.crow.direct', ap, sign, async () => ({ status: 400, json: { detail: 'You hold no budget in that vault' } }))).rejects.toThrow(/HTTP 400\): You hold no budget/);
    await expect(openSignedRequest('https://approve.crow.direct', ap, sign, async () => ({ status: 201, json: { sentence: 'x', url: 'https://evil.example/a/x' } }))).rejects.toThrow(/did not open the request/);
  });

  it('refuses every plan when owner.json says passkey only and the chain shows a key, as on the always-on server', async () => {
    const args = { kind: 'limits', perPayment: '250', perDay: '250', lifetime: '1000' };
    const k = world({ noKey: true, passkeyOnly: true });
    expect(readOwnerConfig(k.dir).passkeyOnly).toBe(true);
    await expect(planCommand(k.dir, k.chain, args, { nowS: NOW })).rejects.toThrow(PASSKEY_ONLY);
    expect(existsSync(join(k.dir, 'pending'))).toBe(false);
    const w = world({ passkey: true, noKey: true, passkeyOnly: true });
    expect((await planCommand(w.dir, w.chain, args, { nowS: NOW })).approve.url).toMatch(/^https:\/\/approve\.crow\.direct\/r\?action=limits&/);
  });

  it('refuses show, plan and adopt from the command line when owner.json says passkey only and the chain shows a key, or cannot be read', async () => {
    const k = world({ noKey: true, passkeyOnly: true });
    const folder = join(k.root, 'agent-0a1b2c3d');
    mkdirSync(folder);
    writeFileSync(join(folder, 'agent.json'), JSON.stringify({ agent: NEW, vault: VAULT }));
    writeFileSync(join(folder, 'rules.json'), '{}');
    writeFileSync(join(folder, PLANNED), '{}');
    const keyChain = async () => k.chain;
    const deadChain = async () => ({ ...k.chain, principal: async () => { throw new Error('the RPC did not answer'); } });
    const out: string[] = [];
    const log = console.log;
    console.log = (l: string) => { out.push(l); };
    try {
      for (const argv of [['show', k.dir], ['plan', k.dir, 'limits', '250', '250', '1000'], ['adopt', k.dir, folder]]) {
        await expect(main(argv, { chain: keyChain })).rejects.toThrow(PASSKEY_ONLY);
        await expect(main(argv, { chain: deadChain })).rejects.toThrow(/the RPC did not answer/);
      }
    } finally {
      console.log = log;
    }
    expect(out).toEqual([]);
    expect(readlinkSync(k.link)).toBe(join(k.root, 'agent-old'));
    expect(existsSync(join(k.dir, 'pending'))).toBe(false);
  });

  it('links the new agent folder to the same gas key when the current one is a link, and copies it when it is a file', () => {
    const bytes = Buffer.from(JSON.stringify(rules([TEST, LABV])));
    for (const linked of [true, false]) {
      const w = world({ noKey: true });
      const target = join(w.root, 'run-gas-key.json');
      writeFileSync(target, '{"privateKey":"0xgas"}');
      if (linked) symlinkSync(target, join(w.link, 'gas-key.json'));
      else writeFileSync(join(w.link, 'gas-key.json'), '{"privateKey":"0xgas"}');
      const made = join(w.root, `agent-${createHash('sha256').update(bytes).digest('hex').slice(0, 8)}`);
      mkdirSync(made);
      writeFileSync(join(made, 'agent.json'), JSON.stringify({ agent: NEW, vault: VAULT }));
      writeFileSync(join(made, 'gas-key.json'), '{"privateKey":"0xnew"}');
      expect(newAgentFolder(w.dir, bytes, 'with-lab.json')).toBe(made);
      expect(lstatSync(join(made, 'gas-key.json')).isSymbolicLink()).toBe(linked);
      if (linked) expect(readlinkSync(join(made, 'gas-key.json'))).toBe(target);
      expect(readFileSync(join(made, 'gas-key.json'), 'utf8')).toBe('{"privateKey":"0xgas"}');
    }
  });

  it('reads an owner.json without a key, and refuses an approve base that is not an https origin', () => {
    const w = world({ noKey: true });
    expect(readOwnerConfig(w.dir)).toMatchObject({ key: {}, approve: { base: 'https://approve.crow.direct', signed: false } });
    const bad = world({ approve: { base: 'http://approve.crow.direct' } });
    expect(() => readOwnerConfig(bad.dir)).toThrow(/approve\.base is an https origin/);
  });
});

describe('a new vault owned by a passkey, set up from chat', () => {
  const WANT = { perPayment: '250', perDay: '500', lifetime: '2000', fund: '2000', days: '30' };
  const PASSKEY = `0x${'cb'.repeat(20)}`;
  const KEYOWNER = `0x${'ee'.repeat(20)}`;
  const NEWVAULT = `0x${'d1'.repeat(20)}`;
  const OTHERVAULT = `0x${'d2'.repeat(20)}`;
  const RULES = rules([TEST, LABV]);
  const hashId = (_p: bigint, agent: string, salt: string) => `0x${createHash('sha256').update(`${agent}${salt}`).digest('hex')}`;
  function setupWorld(o: { approve?: J; staged?: Record<string, unknown>; wallets?: string[] | null } = {}) {
    setGrantIdOf(hashId);
    const w = world({ noKey: true, passkeyOnly: true, close: true, ...(o.approve ? { approve: o.approve } : {}) });
    for (const [name, body] of Object.entries(o.staged ?? { 'vault.json': RULES })) stage(w.dir, name, body);
    const ownerFile = join(w.dir, 'owner.json');
    writeFileSync(ownerFile, JSON.stringify({ ...JSON.parse(readFileSync(ownerFile, 'utf8')), ...(o.wallets === null ? {} : { wallets: o.wallets ?? [PASSKEY] }) }));
    const folder = join(w.root, 'agent-0a1b2c3d');
    const makeFolder = (st: { bytes: Buffer }) => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'agent.json'), JSON.stringify({ agent: NEW, vault: ZERO_ADDRESS, module: `0x${'bf'.repeat(20)}`, vaultClient: { dir: '/x', commit: 'c' } }));
      writeFileSync(join(folder, 'rules.json'), st.bytes);
      return folder;
    };
    const salt = rulesHash(JSON.stringify(RULES));
    const grants = new Map<string, GrantState & { paused?: boolean }>();
    const principals = new Map<string, string>([[NEWVAULT, PASSKEY], [OTHERVAULT, KEYOWNER]]);
    const factory = new Set([NEWVAULT, OTHERVAULT]);
    const ownerVaults = new Map<string, string>([[PASSKEY, NEWVAULT]]);
    const chain: SetupChain = {
      chainId: async () => 11155111,
      isVault: async (v) => factory.has(v),
      principalOf: async (v) => principals.get(v) ?? ZERO_ADDRESS,
      isContract: async (a) => a === PASSKEY,
      grantIn: async (v, a) => grants.get(`${v}:${a}`) ?? null,
      allowList: async () => CAPS.list,
      ownerVaultOf: async (wallet) => ownerVaults.get(wallet) ?? `0x${'f0'.repeat(20)}`,
    };
    const listed: string[] = [];
    const lookup = async () => listed;
    const live = (vault: string, s = salt, agent = NEW) => grants.set(`${vault}:${agent}`, { id: hashId(1n, agent, s), parent: '1', caps: { ...CAPS }, open: 0, closed: false });
    return { ...w, folder, makeFolder, chain, lookup, listed, grants, principals, factory, ownerVaults, live, salt };
  }

  it('plans the setup link from the staged rules: whole-dollar limits, every seller entry as four addresses, and the rules SHA-256 as the budget salt', async () => {
    const w = setupWorld();
    const ap = await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    const q = new URLSearchParams(ap.query);
    expect(ap.url).toBe(`https://approve.crow.direct/r?${ap.query}`);
    expect(Object.fromEntries([...q].filter(([k]) => k !== 'seller'))).toEqual({ action: 'setup', agent: NEW, vaultName: 'Procurement', perPurchase: '250', perDay: '500', total: '2000', days: '30', fund: '2000', rules: w.salt, expires: String(NOW + 86400) });
    expect(q.getAll('seller')).toEqual([SELLER, LAB].map((s) => [s, ADJ.primary, ADJ.fallback, ADJ.appeal].join(',')));
    expect(ap.says).toBe(`Create a new vault owned by your passkey, with a budget for Crow's new agent key 0xa2a2…a2a2: $250 per purchase, $500 per day and $2,000 in total for 30 days, paying only 2 approved sellers (crow-test, robotics-lab) from the staged rules vault.json, then add $2,000.`);
    expect(ap.setup).toEqual({ newAgent: NEW, newFolder: w.folder, rulesSha256: w.salt });
    expect(JSON.parse(readFileSync(join(w.folder, PLANNED), 'utf8'))).toMatchObject({ kind: 'setup', newAgent: NEW, rules: w.salt, staged: 'vault.json' });
  });

  it('takes sellers only from the staged rules: payout addresses, refused sellers left out, at most 20 entries', () => {
    const r = rules([{ ...TEST, payout: `0x${'15'.repeat(20)}` }, { ...LABV, policy: 'refuse' }]);
    expect(setupSellers(r as J)).toEqual([{ vendor: 'crow-test', entry: [`0x${'15'.repeat(20)}`, ADJ.primary, ADJ.fallback, ADJ.appeal].join(',') }]);
  });

  it('refuses a bad form before it makes a key: decimals, zero, words, per payment above per day, days beyond the page', async () => {
    const rows: Array<[Partial<typeof WANT>, RegExp]> = [
      [{ perPayment: '2.5' }, /per payment takes whole dollars/],
      [{ perDay: '0' }, /per day takes whole dollars/],
      [{ lifetime: '1e3' }, /lifetime takes whole dollars/],
      [{ fund: '-5' }, /fund takes whole dollars/],
      [{ days: '100000' }, /days takes a whole number/],
      [{ perPayment: '600' }, /per payment must be at most per day/],
    ];
    for (const [bad, why] of rows) {
      const w = setupWorld();
      let made = 0;
      await expect(planSetup(w.dir, { ...WANT, ...bad }, { nowS: NOW, makeFolder: (st) => { made++; return w.makeFolder(st); } })).rejects.toThrow(why);
      expect(made).toBe(0);
    }
  });

  it('refuses without exactly one staged rules file, or with one that names no payable seller', async () => {
    await expect(planSetup(setupWorld({ staged: {} }).dir, WANT, { nowS: NOW })).rejects.toThrow(/holds no rules file/);
    await expect(planSetup(setupWorld({ staged: { 'a.json': RULES, 'b.json': rules([TEST]) } }).dir, WANT, { nowS: NOW })).rejects.toThrow(/holds 2 rules files \(a\.json, b\.json\)/);
    await expect(planSetup(setupWorld({ staged: { 'a.json': rules([{ ...TEST, policy: 'refuse' }]) } }).dir, WANT, { nowS: NOW })).rejects.toThrow(/names no seller/);
  });

  it('signs the setup request with the new agent key when owner.json asks for sentence codes', async () => {
    const w = setupWorld({ approve: { signed: true } });
    const posted: J[] = [];
    const ap = await setupCommand(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder, signer: async (f) => { expect(f).toBe(w.folder); return async () => ({ agent: NEW, signature: '0xsig' }); }, post: async (url, body) => { posted.push({ url, body }); return { status: 201, json: { sentence: 'amber river quiet lamp stone', url: 'https://approve.crow.direct/a/amber-river-quiet-lamp-stone' } }; } });
    expect(posted[0]).toMatchObject({ url: 'https://approve.crow.direct/requests', body: { agent: NEW, expiresAt: NOW + 86400, signature: '0xsig' } });
    expect(posted[0].body.query).not.toMatch(/expires=/);
    expect(ap).toMatchObject({ sentence: 'amber river quiet lamp stone', setup: { newAgent: NEW, newFolder: w.folder } });
  });

  it('adopts the new vault only once the chain shows a factory vault, owned by a passkey wallet, with a budget for this agent salted with its rules file', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup)).toEqual({ status: 'waiting' });
    w.listed.push(NEWVAULT);
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup)).toEqual({ status: 'waiting' });
    w.live(NEWVAULT);
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup)).toMatchObject({ status: 'done', vault: NEWVAULT, newAgent: NEW, principal: PASSKEY, caps: { perPayment: '3', lifetime: '20' } });
    expect(readlinkSync(w.link)).toBe(w.folder);
    expect(JSON.parse(readFileSync(join(w.folder, 'agent.json'), 'utf8')).vault).toBe(NEWVAULT);
    expect(readOwnerConfig(w.dir).vault).toBe(VAULT);
    expect(existsSync(join(w.folder, PLANNED))).toBe(false);
    expect(await bindingOf({ grantOf: async () => grantId(1n, NEW, w.salt as `0x${string}`), getGrant: async () => ({ parent: 1n, closed: false, paused: false, caps: { list: CAPS.list, expiresAt: 0 } }) }, NEW, rulesHash(readFileSync(join(w.folder, 'rules.json'))), NOW)).toMatchObject({ ok: true });
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup)).toEqual({ status: 'done', vault: NEWVAULT, newAgent: NEW });
  });

  it('attack.setup-key-owned: keeps waiting past a vault owned by a key, one the factory did not make, an unsalted, paused or expired budget, and a budget on another seller list, and says why', async () => {
    const rows: Array<[(w: ReturnType<typeof setupWorld>) => void, RegExp]> = [
      [(w) => { w.live(OTHERVAULT); w.listed.push(OTHERVAULT); }, /owned by a key .*not a contract wallet/],
      [(w) => { w.factory.delete(NEWVAULT); w.live(NEWVAULT); w.listed.push(NEWVAULT); }, /not made by the Crow Vault factory/],
      [(w) => { w.live(NEWVAULT, `0x${'00'.repeat(32)}`); w.listed.push(NEWVAULT); }, /not tied to the agent's rules file/],
      [(w) => { w.live(NEWVAULT); w.grants.get(`${NEWVAULT}:${NEW}`)!.paused = true; w.listed.push(NEWVAULT); }, /is paused/],
      [(w) => { w.live(NEWVAULT); w.grants.get(`${NEWVAULT}:${NEW}`)!.caps.expiresAt = NOW - 1; w.listed.push(NEWVAULT); }, /expired/],
      [(w) => { w.live(NEWVAULT); w.grants.get(`${NEWVAULT}:${NEW}`)!.caps.list = ZERO_ADDRESS; w.listed.push(NEWVAULT); }, /does not use the deployment's seller list/],
    ];
    for (const [arrange, why] of rows) {
      const w = setupWorld({ wallets: null });
      await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
      arrange(w);
      const said: string[] = [];
      expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup, { nowS: NOW, log: (l) => said.push(l) })).toEqual({ status: 'waiting' });
      expect(said.join('\n')).toMatch(why);
      expect(readlinkSync(w.link)).toBe(join(w.root, 'agent-old'));
    }
  });

  it("attack.setup-stranger-wallet: a contract wallet that is not the owners' is never adopted on its own; with no wallets listed, every valid vault waits for an owner's pick", async () => {
    const STRANGER = `0x${'5a'.repeat(20)}`;
    const STRANGER_WALLET = `0x${'5b'.repeat(20)}`;
    for (const wallets of [undefined, null] as const) {
      const w = setupWorld({ wallets });
      await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
      w.factory.add(STRANGER);
      w.principals.set(STRANGER, STRANGER_WALLET);
      const chain = { ...w.chain, isContract: async (x: string) => x === PASSKEY || x === STRANGER_WALLET };
      w.live(STRANGER);
      w.listed.push(STRANGER);
      const r = await adoptVault(w.dir, w.folder, chain, w.lookup);
      if (wallets === null) expect(r).toEqual({ status: 'choose', candidates: [{ vault: STRANGER, principal: STRANGER_WALLET }] });
      else expect(r).toEqual({ status: 'waiting' });
      expect(readlinkSync(w.link)).toBe(join(w.root, 'agent-old'));
      w.live(NEWVAULT);
      w.listed.push(NEWVAULT);
      const r2 = await adoptVault(w.dir, w.folder, chain, w.lookup);
      if (wallets === null) expect(r2.status).toBe('choose');
      else expect(r2).toMatchObject({ status: 'done', vault: NEWVAULT, principal: PASSKEY, ownersWallet: true });
    }
  });

  it('attack.setup-pending: refuses a second setup while one waits for approval, and removes a setup folder a day after its link expired unadopted', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    let made = 0;
    await expect(planSetup(w.dir, WANT, { nowS: NOW + 60, makeFolder: (st) => { made++; return w.makeFolder(st); } })).rejects.toThrow(/already waiting for approval \(agent-0a1b2c3d\)/);
    expect(made).toBe(0);
    await expect(planSetup(w.dir, WANT, { nowS: NOW + 86400 + 60, makeFolder: () => { throw new Error('made'); } })).rejects.toThrow(/made/);
    expect(existsSync(w.folder)).toBe(true);
    await expect(planSetup(w.dir, WANT, { nowS: NOW + 3 * 86400, makeFolder: () => { throw new Error('made'); } })).rejects.toThrow(/made/);
    expect(existsSync(w.folder)).toBe(false);
  });

  it('refuses a pick that does not pass the checks, and leaves the runner where it is', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    w.live(OTHERVAULT);
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup, { pick: OTHERVAULT })).toMatchObject({ status: 'refused', why: expect.stringMatching(/owned by a key/) });
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup, { pick: NEWVAULT })).toMatchObject({ status: 'refused', why: expect.stringMatching(/holds no budget/) });
    expect(readlinkSync(w.link)).toBe(join(w.root, 'agent-old'));
  });

  it('attack.setup-wrong-agent: ignores a budget for another agent, and refuses a folder no setup planned or whose key or rules changed', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    w.live(NEWVAULT, w.salt, OLD);
    w.listed.push(NEWVAULT);
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup)).toEqual({ status: 'waiting' });
    const stray = join(w.root, 'agent-0e0e0e0e');
    mkdirSync(stray);
    writeFileSync(join(stray, 'agent.json'), JSON.stringify({ agent: NEW, vault: ZERO_ADDRESS }));
    expect(await adoptVault(w.dir, stray, w.chain, w.lookup)).toMatchObject({ status: 'refused', why: expect.stringMatching(/setup did not make this agent folder/) });
    await expect(adoptVault(w.dir, join(w.root, 'owner'), w.chain, w.lookup)).rejects.toThrow(/not one owner\.ts made/);
    writeFileSync(join(w.folder, 'agent.json'), JSON.stringify({ agent: OLD, vault: ZERO_ADDRESS }));
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup)).toMatchObject({ status: 'refused', why: expect.stringMatching(/another agent/) });
    writeFileSync(join(w.folder, 'agent.json'), JSON.stringify({ agent: NEW, vault: ZERO_ADDRESS }));
    writeFileSync(join(w.folder, 'rules.json'), JSON.stringify(rules([TEST])));
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup)).toMatchObject({ status: 'refused', why: expect.stringMatching(/rules file changed/) });
    expect(readlinkSync(w.link)).toBe(join(w.root, 'agent-old'));
  });

  it('attack.setup-switch-back: refuses to move the runner back to a setup folder it already left', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    w.live(NEWVAULT);
    w.listed.push(NEWVAULT);
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup)).toMatchObject({ status: 'done' });
    const tmp = `${w.link}.x`;
    symlinkSync(join(w.root, 'agent-old'), tmp);
    renameSync(tmp, w.link);
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup)).toMatchObject({ status: 'refused', why: expect.stringMatching(/runner used it before/) });
    expect(readlinkSync(w.link)).toBe(join(w.root, 'agent-old'));
  });

  it('attack.setup-shared-mark: adopt-vault refuses a folder a seller plan marked, and adopt refuses a folder a setup marked', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    await expect(adoptIfLive(w.dir, w.chain as J, w.folder)).rejects.toThrow(/names another vault/);
    const seller = join(w.root, 'agent-0b0b0b0b');
    mkdirSync(seller);
    writeFileSync(join(seller, 'agent.json'), JSON.stringify({ agent: NEW, vault: ZERO_ADDRESS }));
    writeFileSync(join(seller, 'rules.json'), JSON.stringify(RULES));
    writeFileSync(join(seller, PLANNED), JSON.stringify({ newAgent: NEW, expiresAt: NOW }));
    w.live(NEWVAULT);
    w.listed.push(NEWVAULT);
    expect(await adoptVault(w.dir, seller, w.chain, w.lookup)).toMatchObject({ status: 'refused', why: expect.stringMatching(/setup did not make/) });
    expect(readlinkSync(w.link)).toBe(join(w.root, 'agent-old'));
  });

  it('attack.setup-two-vaults: with no wallets pinned, offers both valid vaults, and adopts the one an owner picks', async () => {
    const w = setupWorld({ wallets: null });
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    w.principals.set(OTHERVAULT, PASSKEY);
    w.live(NEWVAULT);
    w.live(OTHERVAULT);
    w.listed.push(NEWVAULT, OTHERVAULT);
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup)).toEqual({ status: 'choose', candidates: [{ vault: NEWVAULT, principal: PASSKEY }, { vault: OTHERVAULT, principal: PASSKEY }] });
    expect(readlinkSync(w.link)).toBe(join(w.root, 'agent-old'));
    expect(await adoptVault(w.dir, w.folder, w.chain, async () => { throw new Error('a pick never looks up'); }, { pick: OTHERVAULT })).toMatchObject({ status: 'done', vault: OTHERVAULT, principal: PASSKEY, ownersWallet: false });
    expect(readlinkSync(w.link)).toBe(w.folder);
  });

  it('attack.setup-stranger-vault: a vault a stranger made from the setup link, owned by their own contract, with their own seller list contract, is not adopted', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    const STRANGER = `0x${'5a'.repeat(20)}`;
    const STRANGER_WALLET = `0x${'5b'.repeat(20)}`;
    w.factory.add(STRANGER);
    w.principals.set(STRANGER, STRANGER_WALLET);
    const chain = { ...w.chain, isContract: async (a: string) => a === PASSKEY || a === STRANGER_WALLET };
    w.live(STRANGER);
    w.grants.get(`${STRANGER}:${NEW}`)!.caps.list = `0x${'5c'.repeat(20)}`;
    w.listed.push(STRANGER);
    const r = await adoptVault(w.dir, w.folder, chain, w.lookup);
    expect(r.status).not.toBe('done');
    expect(readlinkSync(w.link)).toBe(join(w.root, 'agent-old'));
  });

  it('attack.setup-decoy-refusal: a key-owned decoy vault listed before the owner approves does not end the wait', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    w.live(OTHERVAULT, `0x${'00'.repeat(32)}`);
    w.listed.push(OTHERVAULT);
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup)).toEqual({ status: 'waiting' });
  });

  it('attack.setup-paused-grant: a vault whose budget is paused or already expired is not adopted', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    w.live(NEWVAULT);
    w.grants.get(`${NEWVAULT}:${NEW}`)!.caps.expiresAt = 1;
    w.listed.push(NEWVAULT);
    expect((await adoptVault(w.dir, w.folder, w.chain, w.lookup)).status).not.toBe('done');
  });

  it('attack.setup-reverting-candidate: one listed address that reverts on grantOf does not abort the poll', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    const BAD = `0x${'0b'.repeat(20)}`;
    const chain = { ...w.chain, grantIn: async (v: string, a: string) => { if (v === BAD) throw new Error('execution reverted'); return w.chain.grantIn(v, a); } };
    w.live(NEWVAULT);
    w.listed.push(BAD, NEWVAULT);
    expect(await adoptVault(w.dir, w.folder, chain, w.lookup)).toMatchObject({ status: 'done', vault: NEWVAULT });
  });

  it('attack.setup-pick-bypasses-wallets: with owner.wallets pinned, an explicit pick of a stranger contract wallet vault is not adopted', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    const STRANGER = `0x${'5a'.repeat(20)}`;
    const STRANGER_WALLET = `0x${'5b'.repeat(20)}`;
    w.factory.add(STRANGER);
    w.principals.set(STRANGER, STRANGER_WALLET);
    const chain = { ...w.chain, isContract: async (a: string) => a === PASSKEY || a === STRANGER_WALLET };
    w.live(STRANGER);
    const r = await adoptVault(w.dir, w.folder, chain, w.lookup, { pick: STRANGER, nowS: NOW });
    expect(r.status).not.toBe('done');
    expect(readlinkSync(w.link)).toBe(join(w.root, 'agent-old'));
  });

  it('attack.setup-lookup-flood: fifty decoy vaults listed first do not hide the owners\' vault', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    for (let k = 0; k < 50; k++) { const d = `0x${k.toString(16).padStart(2, '0').repeat(20)}`; w.factory.add(d); w.principals.set(d, KEYOWNER); w.live(d, `0x${'00'.repeat(32)}`); w.listed.push(d); }
    w.live(NEWVAULT);
    w.listed.push(NEWVAULT);
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup, { nowS: NOW })).toMatchObject({ status: 'done', vault: NEWVAULT });
  });


  it('with wallets pinned, looks only at the vault each owner wallet would own, and never asks the lookup', async () => {
    const w = setupWorld();
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    const noLookup = async () => { throw new Error('the lookup was asked'); };
    expect(await adoptVault(w.dir, w.folder, w.chain, noLookup, { nowS: NOW })).toEqual({ status: 'waiting' });
    w.live(NEWVAULT);
    expect(await adoptVault(w.dir, w.folder, w.chain, noLookup, { nowS: NOW })).toMatchObject({ status: 'done', vault: NEWVAULT, ownersWallet: true });
  });

  it('without wallets, keeps the newest 50 addresses the lookup lists', async () => {
    const w = setupWorld({ wallets: null });
    await planSetup(w.dir, WANT, { nowS: NOW, makeFolder: w.makeFolder });
    w.live(NEWVAULT);
    w.listed.push(NEWVAULT);
    for (let k = 0; k < 60; k++) w.listed.push(`0x${(k + 16).toString(16).padStart(2, '0').repeat(20)}`);
    expect((await adoptVault(w.dir, w.folder, w.chain, w.lookup, { nowS: NOW })).status).toBe('waiting');
    w.listed.splice(0, 1);
    w.listed.push(NEWVAULT);
    expect(await adoptVault(w.dir, w.folder, w.chain, w.lookup, { nowS: NOW })).toEqual({ status: 'choose', candidates: [{ vault: NEWVAULT, principal: PASSKEY }] });
  });

  it("attack.setup-bot-blocks: an owner's setup replaces a waiting setup a bot started, not one an owner started, and an owner can cancel either", async () => {
    const w = setupWorld();
    await planSetup(w.dir, { ...WANT, by: 'bot' }, { nowS: NOW, makeFolder: w.makeFolder });
    expect(JSON.parse(readFileSync(join(w.folder, PLANNED), 'utf8')).by).toBe('bot');
    await expect(planSetup(w.dir, { ...WANT, by: 'bot' }, { nowS: NOW + 60, makeFolder: () => { throw new Error('made'); } })).rejects.toThrow(/already waiting for approval/);
    const second = join(w.root, 'agent-0c0c0c0c');
    const make2 = (st: { bytes: Buffer }) => { mkdirSync(second); writeFileSync(join(second, 'agent.json'), JSON.stringify({ agent: NEW, vault: ZERO_ADDRESS })); writeFileSync(join(second, 'rules.json'), st.bytes); return second; };
    await planSetup(w.dir, { ...WANT, by: 'owner' }, { nowS: NOW + 120, makeFolder: make2 });
    expect(existsSync(w.folder)).toBe(false);
    await expect(planSetup(w.dir, { ...WANT, by: 'owner' }, { nowS: NOW + 180, makeFolder: () => { throw new Error('made'); } })).rejects.toThrow(/already waiting for approval \(agent-0c0c0c0c\)/);
    expect(cancelSetups(w.dir)).toEqual([second]);
    expect(existsSync(second)).toBe(false);
  });
});
