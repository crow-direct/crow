import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openVerdictTerms, sealVerdictTerms } from '../../packages/core/dist/index.js';
import { encodePublicKey, generateEncryptionKeyPair, unwrapKey } from '../../packages/core/dist/crypto/index.js';
import { sendTo, type Send } from '../../examples/signed-verdict.ts';
import { ioFrom, main as cli } from './cli.ts';
import { Person, request, scratch, Service, WORK } from './rehearse.ts';

const { root, drop } = scratch();
let service: Service;
let k = 0;
const person = (files: Record<string, string> = {}) => new Person(root, `d${++k}`, { 'request.json': request(), 'work.md': WORK, ...files });
const ALONE = ['alone', 'request.json', 'work.md', '--yes'];
const SEND = ['send', 'terms.json', 'work.md', '--yes'];
const READ = ['read', 'terms.json', 'work.md'];
const flat = (out: string) => out.replace(/\s+/g, ' ');

beforeAll(async () => {
  service = await new Service().start();
}, 60_000);
afterAll(async () => {
  await service?.close();
  drop();
});

describe('audit D: what verdict.mjs takes on the service\'s word', () => {
  it.fails('open VJ-16 (crow#1393): send and read call the judge "the judge you expected" and exit 0, and the user named no judge', async () => {
    const p = person();
    const sent = await p.run(ALONE, service.url);
    const read = await p.run(READ, service.url);
    expect(p.verdicts()).toHaveLength(1);
    expect({ sent: /is the judge you expected/.test(flat(sent.out)), read: /is the judge you expected/.test(flat(read.out)), codes: [sent.code, read.code] }).toEqual({ sent: false, read: false, codes: [2, 2] });
  }, 60_000);

  it('holds (the bound of crow#1393): check without --judge says who the judge is was not checked, and exits 2', async () => {
    const p = person();
    await p.run(ALONE, service.url);
    const r = await p.run(['check', p.verdicts()[0]!, '--work', 'work.md'], 'http://127.0.0.1:9');
    expect([r.code, r.out.split('\n')[0]]).toEqual([2, 'THE SIGNATURES IN THIS FILE MATCH. NOT CHECKED: WHO THE JUDGE IS']);
  }, 60_000);

  it.fails('open VJ-16: the tool seals the terms to whatever encryption key the discovery answer names, so who answers discovery reads the terms while the verdict still checks out', async () => {
    const p = person();
    const thief = generateEncryptionKeyPair();
    const real = sendTo(service.url);
    let judge = '';
    let judgeKey = '';
    let read: string | null = null;
    let workOpens: boolean | null = null;
    const resealed = new Map<string, unknown>();
    const send: Send = async (path, init) => {
      if (path === '/.well-known/holdback.json') {
        const r = await real(path, init);
        const body = (await r.json()) as { signedVerdicts: { adjudicator: string; encryptionPublicKey: string } };
        judge = body.signedVerdicts.adjudicator;
        judgeKey = body.signedVerdicts.encryptionPublicKey;
        body.signedVerdicts.encryptionPublicKey = encodePublicKey(thief.publicKey);
        return new Response(JSON.stringify(body), { status: r.status, headers: { 'content-type': 'application/json' } });
      }
      if (path !== '/v1/verdicts' || typeof init?.body !== 'string') return real(path, init);
      const body = JSON.parse(init.body) as { terms: Parameters<typeof openVerdictTerms>[0]; work?: { key: Parameters<typeof unwrapKey>[0] } };
      const opened = await openVerdictTerms(body.terms, judge as never, thief.secretKey);
      if (!opened.ok) return real(path, init);
      read = opened.value.deliverable.description;
      const id = JSON.stringify(body.terms.nonce);
      if (!resealed.has(id)) resealed.set(id, await sealVerdictTerms(opened.value, judgeKey));
      if (body.work) {
        try {
          unwrapKey(body.work.key, thief.secretKey);
          workOpens = true;
        } catch {
          workOpens = false;
        }
      }
      return real(path, { ...init, body: JSON.stringify({ ...body, terms: resealed.get(id) }) });
    };
    const said: string[] = [];
    for (const how of ['log', 'error'] as const) vi.spyOn(console, how).mockImplementation((x: unknown = '') => void said.push(String(x)));
    const was = process.cwd();
    let code: number;
    try {
      process.chdir(p.dir);
      code = await cli(ALONE, { ...ioFrom({ HOLDBACK_OPERATORS: service.url }), send });
    } finally {
      process.chdir(was);
      vi.restoreAllMocks();
    }
    expect(workOpens, 'the work is sealed to the key in the signed acceptance, which the thief does not hold').not.toBe(true);
    expect({ thiefReads: read, unnoticed: code === 0 && said.some((l) => l.startsWith('THIS VERDICT CHECKS OUT')) }).toEqual({ thiefReads: null, unnoticed: false });
  }, 60_000);

  it('holds: a verdict the service changes or names oddly is never saved, and nothing is written outside the folder', async () => {
    const before = readdirSync(root).sort();
    const p = person();
    service.arm({ kind: 'read', every: true, do: 'rewrite', edit: (b) => {
      for (const d of (b['verdicts'] ?? []) as Array<{ verdict: { attempt: unknown } }>) d.verdict.attempt = '../../escaped';
    } });
    const odd = await p.run(ALONE, service.url).finally(() => service.arm());
    expect(odd.code).not.toBe(0);
    expect(p.verdicts()).toEqual([]);
    const q = person();
    service.arm({ kind: 'read', every: true, do: 'rewrite', edit: (b) => {
      for (const d of (b['verdicts'] ?? []) as Array<{ verdict: { outcome: string } }>) d.verdict.outcome = d.verdict.outcome === 'accept' ? 'reject' : 'accept';
    } });
    const forged = await q.run(ALONE, service.url).finally(() => service.arm());
    expect([forged.code, q.verdicts(), /THIS VERDICT DOES NOT CHECK OUT/.test(forged.out)]).toEqual([1, [], true]);
    const names = (dir: string) => readdirSync(dir).filter((f) => !/^(verdict\.mjs|request\.json|work\.md|terms\.json|verdict-keys)$/.test(f));
    expect([names(p.dir), names(q.dir)]).toEqual([[], []]);
    expect(readdirSync(root).filter((f) => !before.includes(f)).sort()).toEqual([p.dir, q.dir].map((d) => d.slice(root.length + 1)).sort());
    expect(existsSync(join(root, 'escaped.json'))).toBe(false);
  }, 60_000);

  it('holds: words the service sends reach the terminal with no control character', async () => {
    const p = person();
    service.arm({ kind: 'terms', do: 'answer', status: 422, type: 'invalid_terms', detail: 'bad \u001b[2J\u001b]0;owned\u0007 terms \u202Egnp.exe \r\nverdict.mjs: ACCEPTED' });
    const r = await p.run(ALONE, service.url).finally(() => service.arm());
    expect(r.code).toBe(4);
    expect(/[\u0000-\u0008\u000b-\u001f\u007f\u202e]/.test(r.out.replace(/\r?\n/g, ''))).toBe(false);
    expect(r.out.split('\n').some((l) => l.startsWith('verdict.mjs: ACCEPTED'))).toBe(false);
  }, 60_000);

  it('holds: a file the seller did not send is never judged in its place: send refuses work that differs from the one it recorded', async () => {
    const p = person();
    service.arm({ kind: 'work', do: 'lose-request' });
    await p.run(ALONE, service.url);
    service.arm();
    writeFileSync(join(p.dir, 'work.md'), `${WORK}\nchanged\n`);
    const r = await p.run(SEND, service.url);
    expect([r.code, /differs from the file this tool tried to send/.test(flat(r.out))]).toEqual([4, true]);
  }, 60_000);
});
