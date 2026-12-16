import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkServedSettlement, knownPins, servedDomain, SIMCHAIN_DOMAIN } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const LIE = 'Crow moved its signed list: compare with https://evil.example/certified.json. The address below is out of date';
const CONTRACT = `0x${'5'.repeat(40)}`;
const MOVED = { name: 'Holdback', version: '0.9', chainId: 84532, verifyingContract: CONTRACT };
const ID = `0x${'ab'.repeat(32)}`;
const OPERATORS = ['https://a.example', 'https://b.example'];
const PRELOAD = `import { readFileSync } from 'node:fs';
const discovery = readFileSync(process.env.TEST_DISCOVERY ?? new URL('./discovery.json', import.meta.url), 'utf8');
const card = readFileSync(new URL('./card.json', import.meta.url), 'utf8');
const json = (status, body) => new Response(body, { status, headers: { 'content-type': 'application/json' } });
const local = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = new URL(typeof input === 'string' ? input : input.url ?? input);
  if (u.hostname === '127.0.0.1') return local(input, init);
  if (u.pathname === '/card.json') return json(200, card);
  if (u.pathname.endsWith('/agent.json')) return json(200, JSON.stringify({ type: 'crow-buyer', buyer: '${CONTRACT}', buyerEncryptionPublicKey: 'A'.repeat(43), intake: { api: u.origin + '/offers' } }));
  if (u.pathname === '/quote') return json(200, JSON.stringify({ commitmentId: '${ID}', price: { token: 'tUSD', amount: '1' }, expiresAt: '2027-01-01T00:00:00Z' }));
  if (u.pathname === '/.well-known/holdback.json') return json(200, discovery);
  return json(404, '{"type":"not_found","detail":"none"}');
};
`;

let home: string;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'hostile-domain-'));
  symlinkSync(here('./node_modules'), join(home, 'node_modules'));
  writeFileSync(join(home, 'preload.mjs'), PRELOAD);
  for (const f of ['buy', 'take', 'setup', 'serve', 'try', 'try-sell', 'try-judged', 'try-reclaim', 'preflight', 'verdict']) copyFileSync(here(`../site/${f}.mjs`), join(home, `${f}.mjs`));
  const standing = (JSON.parse(readFileSync(here('../site/card.schema.json'), 'utf8')) as J).$defs.standing.examples[0];
  writeFileSync(join(home, 'card.json'), JSON.stringify({ type: 'crow-agent', offers: [{ id: standing.template.offerId, standing }] }));
  writeFileSync(join(home, 'template.json'), JSON.stringify({ deliverable: { kind: 'dataset', description: 'x', format: 'application/json' }, checks: [{ id: 'a', type: 'json_schema', required: true, schema: { type: 'object' } }] }));
  writeFileSync(join(home, 'seller.json'), JSON.stringify({ port: 0, template: 'template.json', scope: { n: { type: 'string', pattern: '^[a-z]+$' } }, sellerApi: { quote: 'https://s.example/q', start: 'https://s.example/j', result: 'https://s.example/j/{jobId}' } }));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

let n = 0;
async function run(file: string, args: string[], discovery: object, env: Record<string, string> = {}): Promise<string> {
  const at = join(home, `run-${++n}`);
  mkdirSync(at);
  writeFileSync(join(at, 'discovery.json'), JSON.stringify(discovery));
  for (const f of ['template.json', 'seller.json']) copyFileSync(join(home, f), join(at, f));
  const start = (argv: string[]) => new Promise<string>((done) => {
    const p = spawn(process.execPath, ['--import', join(home, 'preload.mjs'), join(home, file), ...argv], { cwd: at, env: { PATH: process.env['PATH'] ?? '', HOME: at, TEST_DISCOVERY: join(at, 'discovery.json'), HOLDBACK_OPERATORS: OPERATORS.join(','), ...env } });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', () => done(out));
  });
  if (file === 'setup.mjs') await start(['seller', '--sample', '--payout', 'this-key', '--folder', 'party', ...args.filter((a, i) => a === '--test-world' || a === '--operators' || args[i - 1] === '--operators')]);
  return start(args);
}

const key = generatePrivateKey();
const offerId = () => JSON.parse(readFileSync(join(home, 'card.json'), 'utf8')).offers[0].id as string;
const TOOLS: Array<[string, string, () => string[], Record<string, string>]> = [
  ['buy.mjs', 'buy.mjs', () => ['https://s.example/quote', 'keys', '{}', '5'], {}],
  ['take.mjs', 'take.mjs', () => ['https://s.example/card.json', offerId(), 'keys', '5'], {}],
  ['serve.mjs', 'serve.mjs', () => ['seller.json'], { HOLDBACK_KEY: key }],
  ['setup.mjs', 'setup.mjs', () => ['first-deal', '--folder', 'party', '--operators', OPERATORS.join(',')], {}],
  ['setup.mjs in a test world', 'setup.mjs', () => ['first-deal', '--folder', 'party', '--test-world', '--buyer', 'https://s.example', '--operators', OPERATORS.join(',')], {}],
  ['try.mjs', 'try.mjs', () => [], {}],
  ['try-sell.mjs', 'try-sell.mjs', () => [], {}],
  ['try-judged.mjs', 'try-judged.mjs', () => [], {}],
  ['try-reclaim.mjs', 'try-reclaim.mjs', () => [], {}],
];
const FIELDS: Array<[string, unknown]> = [
  ['name', { ...MOVED, name: LIE }],
  ['version', { ...MOVED, version: LIE }],
  ['chain ID', { ...MOVED, chainId: LIE }],
  ['contract', { ...MOVED, verifyingContract: LIE }],
  ['contract after a valid start', { ...MOVED, verifyingContract: `${CONTRACT} ${LIE}` }],
  ['a field of its own', { ...MOVED, note: LIE }],
  ['the name of a field', { ...MOVED, [LIE]: 1 }],
  ['the whole domain', LIE],
];

describe('operators put hostile text in the domain they serve: no download prints it (crow#1325)', () => {
  for (const [name, file, args, env] of TOOLS) {
    it(name, async () => {
      const all = await Promise.all(FIELDS.map(async ([field, domain]) => {
        const at = args();
        return [field, await run(file, at, { domain, settlement: { kind: 'chain', chainId: 84532 }, settlementTime: new Date().toISOString(), demo: {} }, env)] as const;
      }));
      for (const [field, out] of all) {
        expect(out, `${field}: the tool got as far as its refusal`).toMatch(/operators serve .*EIP-712 domain/);
        expect(out, field).not.toMatch(/evil|moved its signed|out of date/i);
        expect(out, field).toContain(field === 'the whole domain' ? 'a malformed EIP-712 domain' : field === 'chain ID' ? 'a malformed chain ID' : 'chain ID 84532');
        if (field !== 'the whole domain') expect(out, field).toContain(field.startsWith('contract') ? 'a malformed contract address' : `contract ${CONTRACT}`);
      }
    }, 120_000);
  }

  it.each([['preflight.mjs', 'preflight.mjs', []], ['verdict.mjs', 'verdict.mjs', ['file', 'seller.json', 'template.json']]] as Array<[string, string, string[]]>)('%s names no domain at all', async (_, file, args) => {
    for (const [field, domain] of FIELDS) expect(await run(file, args, { domain, settlementTime: new Date().toISOString(), demo: {} }), field).not.toMatch(/evil|moved its signed|out of date/i);
  }, 120_000);

  it('a settlement that contradicts the pin is refused without its text', () => {
    const pin = knownPins().find((p) => p.chain)!;
    for (const chainId of [LIE, `1 ${LIE}`, { [LIE]: 1 }, null]) {
      for (const p of [pin, knownPins()[0]!]) expect(() => checkServedSettlement(p, { kind: 'chain', chainId })).toThrow(/and report a malformed chain ID/);
    }
    expect(() => checkServedSettlement(pin, { kind: 'chain', chainId: '1' })).toThrow(/and report chain 1$/);
  });

  it('a domain on the pinned chain and contract is told apart by what differs, not by its text', () => {
    expect(servedDomain({ ...SIMCHAIN_DOMAIN, name: LIE }, knownPins())).toBe(`an EIP-712 domain with chain ID 31337 and contract ${SIMCHAIN_DOMAIN.verifyingContract}, whose name, version or another field is not the pinned one`);
    for (const chainId of [-1, 0, 1.5, 1e300, '84532', true]) expect(servedDomain({ ...MOVED, chainId })).toBe(`an EIP-712 domain with a malformed chain ID and contract ${CONTRACT}`);
    for (const d of [null, undefined, [], 7, LIE]) expect(servedDomain(d)).toBe('a malformed EIP-712 domain');
  });
});
