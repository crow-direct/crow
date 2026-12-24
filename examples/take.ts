import { told } from './voice.ts';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commitmentId, encodeStandingSignature, parseCommitment, parseDelivery, recoversFrom, holdbackDomain, signTerms, STANDING_DELIVERY, standingDeliveryFor, TAKE, takeTerms, templateDigest, toTimestamp, type Address, type CommitmentTerms, type Hex32, type StandingOffer, type TakeFill, type Timestamp } from '@holdback/core';
import { concat, encodeAbiParameters, getContractAddress, type Hex } from 'viem';
import { Agent } from './agent.ts';
import { asReceived, noLinks, ownValue, stateName, takeIn, wordsIn } from './answers.ts';
import { FaucetLimited, loadKeys, makeKeys, openDeals, printable, type BuyerSigner, type Offer } from './buyer-signer.ts';
import { command } from './entry.ts';
import { releaseList, releaseNotice, releasesUrl, UNPINNED_HINT, type Releases } from './release.ts';
import { STANDING_SELLER_CREATION_CODE } from './standing-seller-code.ts';
import { checkServedSettlement, commitmentIdOf, domainKey, isAddressText, jcs, knownPins, moneyAddressWarnings, operatorFeeOf, Refusal, servedDomain, type Pin } from './verify.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const DETERMINISTIC_DEPLOYER: Address = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
export const BLOCK_BACK_SEC = 24;
export const CARD_MAX_BYTES = 1_048_576;
const DELIVERY_SEEN_MS = 90_000;

const TEST_CHAINS = [11155111, 31337];
const TEXT_MIME = /^(text\/[a-z0-9.+-]+|application\/(json|xml|yaml|x-ndjson|ld\+json))(;.*)?$/i;
const HEX32 = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const DEC = /^(0|[1-9][0-9]{0,77})$/;
const isRecord = (x: unknown): x is Record<string, J> => typeof x === 'object' && x !== null && !Array.isArray(x);
const lc = (x: unknown) => String(x).toLowerCase();
const shown = (v: unknown) => printable(ownValue([...jcs(v ?? null)].slice(0, 200).join('')));
const refuse = (why: string): never => {
  throw new Refusal(`refusing to sign: ${why}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sh = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

export function sellerAddressOf(key: Address, salt: Hex32): Address {
  const initCode = concat([STANDING_SELLER_CREATION_CODE, encodeAbiParameters([{ type: 'address' }], [key])]);
  return lc(getContractAddress({ opcode: 'CREATE2', from: DETERMINISTIC_DEPLOYER, salt, bytecode: initCode })) as Address;
}

const cardJson = (text: string): J => {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('the card is not valid JSON');
  }
};
export function cardFrom(text: string): J {
  if (/^\s*\{/.test(text)) return cardJson(text);
  const blocks = [...text.matchAll(/<script\b[^>]*?\sid\s*=\s*["']crow-agent["'][^>]*>([\s\S]*?)<\/script>/gi)];
  if (blocks.length === 0) throw new Error('the page holds no crow-agent card: no <script id="crow-agent"> block, and it is not JSON');
  if (blocks.length > 1) throw new Error(`the page holds ${blocks.length} crow-agent blocks, not one: take the card from its agent.json`);
  return cardJson(blocks[0]![1]!);
}

async function capped(res: Response, max: number, what: string): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const chunk of res.body ?? []) {
    n += (chunk as Uint8Array).byteLength;
    if (n > max) throw new Error(`${what} is above the ${max} bytes this file reads`);
    parts.push(chunk as Uint8Array);
  }
  return new Uint8Array(Buffer.concat(parts));
}

export async function fetchCard(url: string): Promise<{ origin: string; card: J }> {
  const u = new URL(url);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error(`the card URL must be https (or http on this machine), not ${u.protocol}`);
  if (u.username || u.password) throw new Error('the card URL must not carry a user name or password');
  const res = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`the card at ${u.origin}${u.pathname.slice(0, 120)} answered ${res.status}`);
  const body = await capped(res, CARD_MAX_BYTES, 'the card');
  return { origin: u.origin, card: takeIn('card', cardFrom(new TextDecoder('utf-8', { fatal: true }).decode(body))) };
}

export type StandingEntry = { chainId: number; seller: Address; key: Address; salt: Hex32; template: StandingOffer; signature: Hex };

const TEMPLATE_KEYS = ['rules', 'expiresAt', 'offerId', 'terms', 'delivery'];
const TERMS_KEYS = ['schemaVersion', 'clubId', 'rulebookHash', 'sellerPayoutAddress', 'deliverable', 'acceptance', 'price', 'adjudication', 'remedy', 'timing'];
const TIMING_KEYS = ['offerExpiresAt', 'fundBy', 'deliverBy', 'judgeBy', 'fallbackBy', 'appealWindowSec', 'appealDecideSec', 'rejectGraceSec', 'maxSubmissions', 'disputeBy', 'disputeJudgeSec', 'disputeFallbackSec'];
const DELIVERY_KEYS = ['ciphertext', 'plaintextSha256', 'plaintextMime', 'encryptedKeys', 'submittedAt'];

function only(o: unknown, where: string, allowed: string[], required: string[] = allowed): Record<string, J> {
  if (!isRecord(o)) return refuse(`${where} is not an object`);
  for (const k of Object.keys(o)) if (!allowed.includes(k)) refuse(`${where}.${shown(k.slice(0, 40))} is not a field a standing offer holds`);
  for (const k of required) if (o[k] === undefined) refuse(`${where} has no ${k}`);
  return o;
}

export function entryOf(card: J, offerId: string): StandingEntry {
  if (!isRecord(card) || card['type'] !== 'crow-agent') refuse('the card is not a crow-agent card');
  if (!Array.isArray(card['offers'])) return refuse('the card lists no offers');
  const offers = (card['offers'] as J[]).filter((o) => isRecord(o) && o['id'] === offerId);
  if (offers.length !== 1) refuse(`the card lists ${offers.length} offers with the id ${shown(offerId)}, not one`);
  const s = asReceived(offers[0]!['standing']);
  if (!isRecord(s)) refuse(`the card's offer ${shown(offerId)} has no standing entry: it is not a standing offer, so take it with buy.mjs`);
  const e = s as Record<string, J>;
  for (const k of ['chainId', 'seller', 'key', 'salt', 'template', 'signature']) if (e[k] === undefined) refuse(`standing has no ${k}`);
  if (!Number.isSafeInteger(e['chainId']) || e['chainId'] < 1) refuse('standing.chainId is not a chain ID');
  for (const k of ['seller', 'key']) if (!ADDRESS.test(lc(e[k])) || typeof e[k] !== 'string') refuse(`standing.${k} is not an address`);
  if (typeof e['salt'] !== 'string' || !HEX32.test(lc(e['salt']))) refuse('standing.salt is not 32 bytes as 0x and 64 hex characters');
  if (typeof e['signature'] !== 'string' || !/^0x([0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/.test(e['signature'])) refuse("standing.signature is not the key's 64- or 65-byte signature");
  const t = only(e['template'], 'standing.template', TEMPLATE_KEYS, TEMPLATE_KEYS.filter((k) => k !== 'delivery'));
  const terms = only(t['terms'], 'standing.template.terms', TERMS_KEYS);
  only(terms['timing'], 'standing.template.terms.timing', TIMING_KEYS, TIMING_KEYS.slice(0, 8));
  if (t['delivery'] !== undefined) only(t['delivery'], 'standing.template.delivery', DELIVERY_KEYS);
  if (t['offerId'] !== offerId) refuse(`the template's offerId is ${shown(t['offerId'])}, not the card's offer ${shown(offerId)}`);
  return { chainId: e['chainId'], seller: lc(e['seller']) as Address, key: lc(e['key']) as Address, salt: lc(e['salt']) as Hex32, template: structuredClone(t) as StandingOffer, signature: e['signature'] as Hex };
}

export async function checkEntry(e: StandingEntry, pin: Pin): Promise<void> {
  if (!pin.chain) refuse('take.mjs takes a standing offer on a chain: the operators serve SimChain');
  if (!TEST_CHAINS.includes(pin.domain.chainId)) refuse(`chain ${pin.domain.chainId} is not Sepolia (11155111) or a local chain (31337): this file moves test tokens only`);
  if (e.chainId !== pin.domain.chainId) refuse(`the standing offer is on chain ${e.chainId}, not the pinned chain ${pin.domain.chainId}`);
  if (lc(e.template.rules) !== lc(pin.domain.verifyingContract)) refuse(`the template names the rules deployment ${shown(e.template.rules)}, not the pinned ${pin.domain.verifyingContract}`);
  const want = sellerAddressOf(e.key, e.salt);
  if (want !== e.seller) refuse(`the seller address ${e.seller} does not follow from the key ${e.key} and the salt ${e.salt}: HoldbackStandingSeller with that key is at ${want}, so the code at ${e.seller} is not known`);
  const t = e.template.terms;
  if (lc(t.price?.token) !== lc(pin.token.id) || lc(t.adjudication?.fee?.token) !== lc(pin.token.id)) refuse(`the template's price and fee are not both in the pinned token ${pin.token.id} (${pin.token.symbol})`);
  if (!DEC.test(String(t.price?.amount)) || !DEC.test(String(t.adjudication?.fee?.amount))) refuse("the template's price or fee is not base units as a decimal string");
  let digest: Hex32;
  try {
    digest = templateDigest(e.template, e.seller, e.chainId);
  } catch {
    return refuse('the template does not encode as a standing offer');
  }
  if (!(await recoversFrom(digest, e.signature, e.key))) refuse(`the template's signature is not the key ${e.key}'s under the seller contract's domain`);
  const mime = String(e.template.delivery?.plaintextMime ?? 'text/plain');
  if (!TEXT_MIME.test(mime)) refuse(`the standing delivery's file is ${shown(mime)}: this file opens text files only, so it would pay for a file it cannot write`);
}

export function takeOf(e: StandingEntry, fill: TakeFill, buyerSignature: Hex = `0x${'00'.repeat(65)}`): { terms: CommitmentTerms; id: Hex32; sellerSignature: Hex; body: J } {
  const terms = takeTerms(e.template, fill, e.seller);
  if (terms.disclosure.level !== 'public') refuse(`the take's disclosure is ${shown(terms.disclosure)}, not public`);
  const id = commitmentId(terms);
  if (lc(commitmentIdOf(terms)) !== lc(id)) refuse('the take encodes to two commitment IDs');
  const sellerSignature = encodeStandingSignature(TAKE, e.template, e.signature, fill);
  const body = { ...terms, id, signatures: { seller: sellerSignature, buyer: buyerSignature } };
  const parsed = parseCommitment(body);
  if (!parsed.ok) refuse(`the take does not pass the API's commitment schema: ${printable(noLinks(parsed.error.detail.slice(0, 300)))}`);
  const d = standingDeliveryFor(e.template, id);
  if (d) {
    const delivered = parseDelivery({ ...d, signature: encodeStandingSignature(STANDING_DELIVERY, e.template, e.signature, fill) });
    if (!delivered.ok) refuse(`the template's standing delivery does not pass the API's delivery schema: ${printable(noLinks(delivered.error.detail.slice(0, 300)))}`);
  }
  return { terms, id, sellerSignature, body };
}

type TakeRecord = { version: 1; address: string; card: { url: string; origin: string; offerId: string }; entry: StandingEntry; fill: TakeFill; commitmentId: Hex32; shown: J; posted?: boolean; delivered?: boolean };

const takeFile = (store: string, address: string) => join(store, `${address}.take.json`);
function writeJson(path: string, v: unknown): void {
  writeFileSync(`${path}.tmp`, `${JSON.stringify(v, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
function readRecord(store: string, id: string): TakeRecord {
  for (const f of readdirSync(store).filter((n) => /^0x[0-9a-f]{40}\.take\.json$/.test(n))) {
    const r = JSON.parse(readFileSync(join(store, f), 'utf8')) as TakeRecord;
    if (r.version === 1 && r.commitmentId === id) return r;
  }
  throw new Error(`no take in ${store} shows ${id}: run take.mjs with the card first`);
}
const keyFileOf = (store: string, address: string) => JSON.parse(readFileSync(join(store, `${address}.json`), 'utf8')) as J;

const operators = () => (process.env['HOLDBACK_OPERATORS'] || 'https://api.crow.direct,https://api2.crow.direct').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);

async function connect(privateKey: Hex, encryptionSecretKey: string): Promise<{ agent: Agent; pin: Pin }> {
  const secret = new Uint8Array(Buffer.from(encryptionSecretKey, 'base64url'));
  const boot = new Agent(operators(), privateKey, secret);
  const served = await boot.trusted('/.well-known/holdback.json', (x) => ({ domain: x.domain, settlement: x.settlement ?? null }));
  const found = served.domain;
  const pins = knownPins();
  const pin = pins.find((p) => domainKey(p.domain) === domainKey(found));
  if (!pin) return refuse(`the operators serve ${servedDomain(found, pins)}, not one pinned here. ${UNPINNED_HINT}`);
  checkServedSettlement(pin, served.settlement);
  return { agent: new Agent(operators(), privateKey, secret, pin.domain, pin.chain), pin };
}

async function checkServed(e: StandingEntry, agent: Agent): Promise<void> {
  const t = e.template.terms;
  const now = await agent.settlementNow();
  if (!(now < Date.parse(e.template.expiresAt))) refuse(`the template expired at ${e.template.expiresAt}: the seller contract approves no take of it now`);
  const club = await agent.trusted('/.well-known/holdback.json', (x) => (typeof x.demo?.clubId === 'string' ? x.demo.clubId : null));
  if (club === null) refuse(`clubId is ${shown(t.clubId)}, and the operators name no demo club this tool can read`);
  if (t.clubId !== club) refuse(`clubId is ${shown(t.clubId)}, not the demo club every operator names (${shown(club)})`);
  const { rulebookHash } = await agent.club(t.clubId);
  if (lc(t.rulebookHash) !== lc(rulebookHash)) refuse(`rulebookHash is ${shown(t.rulebookHash)}, not the hash every operator serves for club ${shown(t.clubId)}`);
  const a = t.adjudication;
  const reg = await agent.registration(a.adjudicator);
  for (const [field, got, want] of [['policyId', a.policyId, reg.policy?.id], ['policyHash', a.policyHash, reg.policyHash], ['registryHash', a.registryHash, reg.registry?.hash]] as const) {
    if (lc(got) !== lc(want)) refuse(`${field} is ${shown(got)}, not the primary adjudicator's as every operator serves it (${shown(want)})`);
  }
  const d = e.template.delivery;
  if (d) {
    const uri = String(d.ciphertext?.uri);
    let origin = '';
    try {
      origin = new URL(uri).origin;
    } catch {}
    if (!agent.sources().some((op) => new URL(op).origin === origin)) refuse(`the standing delivery's file is at ${shown(uri)}, not on an operator: this file opens only a file an operator keeps`);
    const want = [a.adjudicator, a.fallbackAdjudicator, a.appealAdjudicator].map(lc).sort();
    const got = (Array.isArray(d.encryptedKeys) ? d.encryptedKeys : []).map((k: J) => lc(k?.recipient)).sort();
    if (jcs(got) !== jcs(want)) refuse(`the standing delivery has envelopes for ${shown(got)}, not one for each of the three adjudicators ${shown(want)}`);
    const bytes = Number(d.ciphertext?.bytes);
    let ct: Uint8Array;
    try {
      const res = await fetch(uri, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`it answered ${res.status}`);
      ct = await capped(res, Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0, 'the standing delivery\'s file');
    } catch (x) {
      return refuse(`the operator does not serve the standing delivery's file at ${shown(uri)} (${printable(String((x as Error).message).slice(0, 120))}): a take of it would be funded and never delivered`);
    }
    if (ct.byteLength !== bytes || `sha256:${createHash('sha256').update(ct).digest('hex')}` !== d.ciphertext.sha256) refuse(`the file at ${shown(uri)} is not the one the template names (its bytes or sha256 differ)`);
  }
}

async function adjudicatorNotices(e: StandingEntry, agent: Agent): Promise<string[]> {
  const listed = await agent.trusted('/.well-known/holdback.json', (x) => (Array.isArray(x.demo?.adjudicators) ? x.demo.adjudicators.map((r: J) => lc(r?.address)) : []));
  const a = e.template.terms.adjudication;
  return ([['primary', a.adjudicator], ['fallback', a.fallbackAdjudicator], ['appeal', a.appealAdjudicator]] as const)
    .filter(([, addr]) => !listed.includes(lc(addr)))
    .map(([role, addr]) => `The ${role} adjudicator ${lc(addr)} is not one the operators' discovery lists: the seller chose it, and it decides whether you pay. Approve only if you trust it.`);
}

async function offerOf(e: StandingEntry, terms: CommitmentTerms, id: Hex32, agent: Agent, pin: Pin): Promise<Offer> {
  const schedule = await agent.operatorFeeSchedule();
  const operator = schedule ? operatorFeeOf(terms.price, schedule) : 0n;
  const price = { token: terms.price.token, amount: terms.price.amount };
  const adjudication = { token: terms.adjudication.fee.token, amount: terms.adjudication.fee.amount };
  const t = terms.timing, at = (s: string) => Date.parse(s) / 1000;
  const a = terms.adjudication;
  return {
    commitmentId: id, seller: e.seller, price,
    fees: { adjudication, operator: { token: price.token, amount: operator.toString() }, total: { token: price.token, amount: (BigInt(price.amount) + BigInt(adjudication.amount) + operator).toString() } },
    deliverable: terms.deliverable, checks: terms.acceptance.deterministicChecks, rubric: terms.acceptance.rubric, deadlines: terms.timing,
    windows: { offerExpiresInSec: at(t.offerExpiresAt) - at(terms.createdAt), fundWithinSec: at(t.fundBy) - at(terms.createdAt), deliverWithinSec: at(t.deliverBy) - at(terms.createdAt), judgeWithinSec: at(t.judgeBy) - at(t.deliverBy), fallbackWithinSec: at(t.fallbackBy) - at(t.judgeBy), appealWindowSec: t.appealWindowSec, appealDecideSec: t.appealDecideSec, rejectGraceSec: t.rejectGraceSec },
    maxSubmissions: t.maxSubmissions,
    adjudicators: { primary: lc(a.adjudicator), fallback: lc(a.fallbackAdjudicator), appeal: lc(a.appealAdjudicator) },
    settlement: { mode: terms.settlement.mode }, disclosure: { level: terms.disclosure.level }, clubId: terms.clubId, rulebookHash: terms.rulebookHash,
    policyId: a.policyId, policyHash: a.policyHash, registryHash: a.registryHash,
    buyerPaymentAddress: lc(terms.buyerPaymentAddress), sellerPayoutAddress: lc(terms.sellerPayoutAddress),
    schemaVersion: terms.schemaVersion, remedy: { onReject: terms.remedy.onReject }, nonce: lc(terms.nonce) as Hex, createdAt: terms.createdAt, token: { ...pin.token },
  };
}

function timeline(terms: CommitmentTerms, nowMs: number): Record<string, { at: string; fromNow: string }> {
  const out: Record<string, { at: string; fromNow: string }> = {};
  for (const k of ['offerExpiresAt', 'fundBy', 'deliverBy', 'judgeBy', 'fallbackBy'] as const) {
    const s = Math.round((Date.parse(terms.timing[k]) - nowMs) / 1000);
    const abs = Math.abs(s), unit = abs >= 86_400 ? `${Math.round(abs / 86_400)} d` : abs >= 3600 ? `${Math.round(abs / 3600)} h` : abs >= 60 ? `${Math.round(abs / 60)} min` : `${abs} s`;
    out[k] = { at: terms.timing[k], fromNow: s >= 0 ? `in ${unit}` : `${unit} ago` };
  }
  return out;
}

const say = (x: unknown) => console.error(printable(JSON.stringify(x)));

let list: Promise<Releases | null> | undefined;
let releaseTold = false;
const readList = () => (list ??= releaseList(releasesUrl(operators(), process.env['CROW_RELEASES_URL'])));
async function tellRelease(nothingOpen: () => boolean | Promise<boolean> = () => false): Promise<void> {
  if (releaseTold) return;
  releaseTold = true;
  const line = await releaseNotice(readList(), nothingOpen);
  if (line) console.error(printable(line));
}

export function expectedSeller(seller: Address): void {
  const expected = process.env['CROW_SELLER'];
  if (expected && !isAddressText(expected)) refuse('CROW_SELLER is not an address: 0x and 40 hex characters, with a valid checksum if in mixed case');
  if (expected && lc(expected) !== seller) refuse(`seller is ${seller}, not the expected ${shown(expected)} (CROW_SELLER): another key signed this standing offer, so it is not the seller you named`);
}

async function show(cardUrl: string, offerId: string, store: string, budget: string): Promise<number> {
  if (printable(store) !== store) throw new Error('the key store path holds a control or invisible character: pick a path the approve line can carry');
  void readList();
  const { origin, card } = await fetchCard(cardUrl);
  const entry = entryOf(card, offerId);
  if (card.seller !== undefined && lc(card.seller) !== entry.seller) refuse(`the card's seller is ${shown(card.seller)}, and its standing entry names ${entry.seller}`);
  expectedSeller(entry.seller);
  const signer = await makeKeys(store, {});
  const keys = keyFileOf(store, signer.address);
  const { agent, pin } = await connect(keys.privateKey, keys.encryptionSecretKey);
  await checkEntry(entry, pin);
  await checkServed(entry, agent);
  const now = await agent.settlementNow();
  const fill: TakeFill = { buyer: signer.address as Address, buyerPaymentAddress: signer.address as Address, buyerEncryptionPublicKey: signer.encryptionPublicKey, nonceSeed: `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')}` as Hex32, createdAt: toTimestamp(Math.floor(now / 1000) * 1000 - BLOCK_BACK_SEC * 1000) as Timestamp };
  const { terms, id } = takeOf(entry, fill);
  if (!(now < Date.parse(terms.timing.offerExpiresAt))) refuse(`the take's offer expires at ${terms.timing.offerExpiresAt}, already past: the template's offer window is shorter than ${BLOCK_BACK_SEC} s`);
  const offer = await offerOf(entry, terms, id, agent, pin);
  const keyNotice = terms.settlement.release === 'on_decision' ? ['The seller commits no key for you (release on_decision): one finished file serves every buyer. The adjudicator that accepts makes your key, and nothing on chain checks it. If that key is wrong, the seller is still paid.'] : [];
  const notices = [...keyNotice, ...moneyAddressWarnings('payout', offer.sellerPayoutAddress, pin, offer.adjudicators), ...(await adjudicatorNotices(entry, agent))];
  for (const w of notices) console.error(printable(w));
  const approve = [...['HOLDBACK_OPERATORS', 'HOLDBACK_DEPLOYMENT'].filter((k) => process.env[k]).map((k) => `${k}=${sh(process.env[k]!)}`), command('take', import.meta.url), 'approve', sh(store), id, budget].join(' ');
  const shownOffer = {
    approval: BigInt(offer.fees.total.amount) > BigInt(budget) ? 'over-budget' : 'needed', budget, card: origin, offerId, key: entry.key, templateExpiresAt: entry.template.expiresAt,
    delivery: entry.template.delivery ? { kind: 'standing: one fixed file for every take, posted by this command after funding', plaintextSha256: entry.template.delivery.plaintextSha256, plaintextMime: entry.template.delivery.plaintextMime, bytes: entry.template.delivery.ciphertext.bytes } : { kind: 'the seller delivers after funding, before deliverBy' },
    ...offer, timeline: timeline(terms, now), ...(notices.length ? { notices } : {}), ...(BigInt(offer.fees.total.amount) > BigInt(budget) ? {} : { approve }),
  };
  writeJson(takeFile(store, signer.address), { version: 1, address: signer.address, card: { url: cardUrl, origin, offerId }, entry, fill, commitmentId: id, shown: shownOffer } satisfies TakeRecord);
  console.log(printable(JSON.stringify(shownOffer)));
  if (shownOffer.approval === 'over-budget') {
    console.error(printable(`The take costs ${offer.fees.total.amount} base units, above ${budget}: nothing is signed or paid.`));
    return 1;
  }
  await tellRelease();
  console.error(printable(`Stopped before signing: nothing is signed or paid. The terms above are the seller's template filled for you, from ${origin}. Fund exactly this take before ${terms.timing.offerExpiresAt}: run`));
  console.error(printable(approve));
  return 3;
}

async function relay(agent: Agent, path: string, body: J): Promise<J> {
  let last: unknown;
  for (const api of agent.sources()) {
    try {
      return await agent.call('POST', path, body, api);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

async function waitState(agent: Agent, id: Hex32, states: string[], until: number): Promise<string> {
  let seen: string[] = [];
  for (let pause = 400; Date.now() < until; await sleep(pause), pause = Math.min(pause * 1.5, 5000)) {
    seen = await Promise.all(agent.sources().map((api) => agent.call('GET', `/v1/commitments/${id}`, undefined, api).then((s: J) => stateName(s.escrowState), () => 'no answer')));
    if (seen.every((s) => states.includes(s))) return seen[0]!;
  }
  throw new Error(`${id} is ${seen.join(' / ')}, not ${states.join(' or ')}, by ${new Date(until).toISOString()}`);
}

async function approve(store: string, id: Hex32, budget: string, stopAfterFunding: boolean): Promise<number> {
  const r = readRecord(store, id);
  expectedSeller(r.entry.seller);
  const keys = keyFileOf(store, r.address);
  const { agent, pin } = await connect(keys.privateKey, keys.encryptionSecretKey);
  if (keys.paid) return afterFunding(agent, store, r, await loadKeys(store, r.address), stopAfterFunding);
  await checkEntry(r.entry, pin);
  await checkServed(r.entry, agent);
  const buyerSignature = await signTerms(keys.privateKey, holdbackDomain(pin.domain.chainId, pin.domain.verifyingContract as Address), takeTerms(r.entry.template, r.fill, r.entry.seller));
  const { terms, body } = takeOf(r.entry, r.fill, buyerSignature);
  if (commitmentId(terms) !== id) refuse(`the take rebuilds to ${commitmentId(terms)}, not the shown ${id}`);
  const offer = await offerOf(r.entry, terms, id, agent, pin);
  for (const f of ['price', 'fees', 'deliverable', 'checks', 'rubric', 'deadlines', 'adjudicators', 'sellerPayoutAddress', 'seller'] as const) {
    if (jcs(offer[f]) !== jcs(r.shown[f])) refuse(`${f} is ${shown(offer[f])}, not the shown ${shown(r.shown[f])}`);
  }
  if (BigInt(offer.fees.total.amount) > BigInt(budget)) refuse(`the take costs ${offer.fees.total.amount} base units, above ${budget}`);
  const offerEnds = Date.parse(terms.timing.offerExpiresAt);
  if (!((await agent.settlementNow()) < offerEnds)) refuse(`the take's offer expired at ${terms.timing.offerExpiresAt}: run take.mjs with the card again for a new take`);

  let signer: BuyerSigner = await loadKeys(store, r.address);
  try {
    await signer.testFunds(offer.fees.total.amount);
  } catch (e) {
    if (!(e instanceof FaucetLimited)) throw e;
    const held = String((await agent.trusted(`/v1/balances/${r.address}`, (x) => x.amount)) ?? '0');
    if (!DEC.test(held) || BigInt(held) < BigInt(offer.fees.total.amount)) {
      await tellRelease();
      console.error(printable(`Stopped: the faucet refused a grant (429: ${e.detail}). It grants again ${e.retryAfterSec === null ? 'within the hour' : `in ${e.retryAfterSec} s`}. Nothing is signed or paid. Run the same approve line again before ${terms.timing.offerExpiresAt}.`));
      return 1;
    }
  }
  const posted = await Promise.all(agent.sources().map((api) => agent.call('GET', `/v1/commitments/${id}`, undefined, api).then(() => true, () => false)));
  if (!posted.some(Boolean)) say({ posted: id, state: stateName((await relay(agent, '/v1/commitments', body)).escrowState) });
  await waitState(agent, id, ['AcceptedByAdjudicator', 'Held', 'Delivered', 'Judging', 'FallbackJudging', 'Escalated', 'Rejected', 'Released', 'Refunded', 'Settled'], offerEnds);
  writeJson(join(store, `${r.address}.json`), { ...keyFileOf(store, r.address), commitmentId: id, checked: { terms, offer } });
  signer = await loadKeys(store, r.address);
  say({ funded: id, paid: (await signer.agreeAndFund(id)).total });
  return afterFunding(agent, store, r, signer, stopAfterFunding);
}

async function afterFunding(agent: Agent, store: string, r: TakeRecord, signer: BuyerSigner, stop: boolean): Promise<number> {
  if (stop) {
    await tellRelease();
    console.error(printable(`Funded ${r.commitmentId} and stopped. Later, run: ${command('take', import.meta.url)} resume ${sh(store)} ${r.commitmentId}`));
    return 0;
  }
  await deliverStanding(agent, store, r);
  return finish(signer, store, r);
}

const deliveryRecorded = (agent: Agent, id: Hex32): Promise<boolean> => agent.trusted(`/v1/commitments/${id}/events?limit=200`, (x) => Array.isArray(x?.items) && x.items.some((e: J) => e.type === 'delivery.submitted')).catch(() => false);

async function deliverStanding(agent: Agent, store: string, r: TakeRecord): Promise<void> {
  const id = r.commitmentId;
  const d = standingDeliveryFor(r.entry.template, id);
  if (!d || r.delivered) return;
  const body = { ...d, signature: encodeStandingSignature(STANDING_DELIVERY, r.entry.template, r.entry.signature, r.fill) };
  let why = 'no operator answered', taken = false;
  for (const api of agent.sources()) {
    if (await deliveryRecorded(agent, id)) break;
    try {
      const out = await agent.call('POST', `/v1/commitments/${id}/deliveries`, body, api);
      taken = true;
      say({ delivered: id, via: new URL(api).origin, state: stateName(out.escrowState) });
    } catch (e) {
      why = told(e).slice(0, 200);
    }
    for (const end = Date.now() + DELIVERY_SEEN_MS; Date.now() < end && !(await deliveryRecorded(agent, id)); ) await sleep(2000);
  }
  const next = `${command('take', import.meta.url)} resume ${sh(store)} ${id}`;
  if (await deliveryRecorded(agent, id)) return writeJson(takeFile(store, r.address), { ...r, delivered: true });
  if (!taken) throw new Error(`the take ${id} is funded, and every operator refused its standing delivery (${printable(why)}). Run: ${next}. It posts it again, and past deliverBy it reclaims the hold`);
  console.error(printable(`Warning: an operator took the standing delivery of ${id}, but the operators do not agree it is recorded. Following the outcome; if it stays Held, run: ${next}`));
}

async function finish(s: BuyerSigner, store: string, r?: TakeRecord): Promise<number> {
  const id = s.commitmentId!;
  const done = await s.openDelivery(id, { onReport: say });
  const file = done.work === null ? null : join(store, `${id}.work`);
  if (file) writeFileSync(file, done.work!, { mode: 0o600 });
  const want = r?.entry.template.delivery?.plaintextSha256, hex = (x: unknown) => String(x).replace(/^sha256:/, '').toLowerCase();
  const other = done.plaintextSha256 !== null && want !== undefined && hex(done.plaintextSha256) !== hex(want);
  if (other) console.error(printable(`Warning: the released file (sha256 ${hex(done.plaintextSha256)}) is not the standing delivery you were shown (sha256 ${hex(want)}): the seller's key delivered another file first, and the checks passed it.`));
  console.log(printable(JSON.stringify({ commitmentId: id, buyer: s.address, paid: s.paid?.total, outcome: done.outcome, ...(done.settlement ? { settlement: done.settlement } : {}), file, plaintextSha256: done.plaintextSha256, ...(other ? { shownPlaintextSha256: want, otherFile: true } : {}), transactions: done.transactions })));
  return 0;
}

function recordOf(store: string, id: string): TakeRecord | undefined {
  try {
    return readRecord(store, id);
  } catch {
    return undefined;
  }
}

async function resume(store: string, id?: string): Promise<number> {
  const deals = id ? [await loadKeys(store, id)] : await openDeals(store);
  if (deals.length === 0) console.error(printable(`No funded take in ${store} is waiting for its outcome.`));
  let failed = 0;
  for (const s of deals) {
    try {
      const r = recordOf(store, s.commitmentId!);
      if (r && !r.delivered) {
        const keys = keyFileOf(store, r.address);
        await deliverStanding((await connect(keys.privateKey, keys.encryptionSecretKey)).agent, store, r);
      }
      await finish(s, store, r && recordOf(store, s.commitmentId!));
    } catch (e) {
      failed++;
      if (wordsIn(e)) console.error(wordsIn(e));
      say({ error: told(e) });
    }
  }
  return failed ? 1 : 0;
}

const USAGE = `usage:
  node take.mjs <card URL> <offer id> <key store directory> <the most you pay, base units>   show the filled take, then stop (exit 3)
  node take.mjs approve <key store directory> <commitment ID> <the most you pay, base units> [--stop-after-funding]   the principal's yes: post, fund, deliver, open
  node take.mjs resume <key store directory> [<commitment ID>]   follow each funded take to its outcome`;

export async function main(args: string[]): Promise<number> {
  const code = await run(args);
  if (args.length < 2 || code === 2) return code;
  await tellRelease(async () => code === 0 && (await openDeals(args[1]!)).length === 0);
  return code;
}

async function run(args: string[]): Promise<number> {
  const [first, a, b, c] = args;
  try {
    if (first === undefined || first === '--help' || first === '-h') {
      (first === undefined ? console.error : console.log)(USAGE);
      return first === undefined ? 2 : 0;
    }
    if (first === 'approve') {
      const stop = args.includes('--stop-after-funding'), rest = args.filter((x) => x !== '--stop-after-funding');
      if (rest.length !== 4 || !HEX32.test(lc(rest[2])) || !DEC.test(rest[3] ?? '')) return (console.error(USAGE), 2);
      return await approve(rest[1]!, lc(rest[2]) as Hex32, rest[3]!, stop);
    }
    if (first === 'resume') {
      if (!a) return (console.error(USAGE), 2);
      return await resume(a, b ? lc(b) : undefined);
    }
    if (!a || !b || !DEC.test(c ?? '')) return (console.error(USAGE), 2);
    return await show(first, a, b, c!);
  } catch (e) {
    if (wordsIn(e)) console.error(wordsIn(e));
    console.error(printable(e instanceof Refusal ? `Stopped, ${e.message}. Nothing more is signed or paid.` : `Stopped: ${told(e)}`));
    return 1;
  }
}
