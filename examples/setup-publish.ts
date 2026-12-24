import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, wrapKeyForRecipients } from '@holdback/core/crypto';
import { commitmentId, encodeStandingSignature, parseCommitment, parseDelivery, recoversFrom, STANDING_DELIVERY, STANDING_SELLER_DOMAIN, standingDeliveryFor, TAKE, takeTerms, templateDigest, templateFrom, templateHash, type Address, type CommitmentTerms, type Hex32, type StandingDeliveryBody, type StandingOffer, type TakeFill, type Timestamp } from '@holdback/core';
import { concat, encodeAbiParameters, encodeFunctionData, getContractAddress, keccak256, stringToBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { problem, takeIn, theirWords, withWords } from './answers.ts';
import { plain as plainLine } from './plain.ts';
import { acceptanceFor, loadConfig, pinnedSeller } from './seller-adapter.ts';
import { runChecks } from './setup-check.ts';
import { addressOf, CARD_FILE, FILES, holdingAddressOf, locked, pinnedReader, readKey, readState, writeState, writeWhole, type Call, type J, type StandingRecord, type State } from './setup-seller.ts';
import { readWorkFile, readyPath } from './setup-work-api.ts';
import { STANDING_SELLER_CREATION_CODE } from './standing-seller-code.ts';
import { jcs, publicOfferTerms } from './verify.ts';

const plain = (s: unknown, max = 300) => plainLine(String(s ?? '')).slice(0, max);
const lc = (s: unknown) => String(s ?? '').toLowerCase();
export const DETERMINISTIC_DEPLOYER: Address = '0x4e59b44847b379578588920ca78fbf26c0b4956c';
export const ZERO_SALT: Hex32 = `0x${'00'.repeat(32)}`;
export const CLOCK_SKEW_MS = 600_000;
export const MANDATE_DAYS = 30;
export const EXAMPLE_BUYER: Address = `0x${'00'.repeat(19)}01`;
const EXAMPLE_KEY = 'A'.repeat(43);
const OFFER_ID = /^[A-Za-z0-9._-]{1,80}$/;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') as Timestamp;

export function sellerAddressOf(key: Address, salt: Hex32 = ZERO_SALT): Address {
  const initCode = concat([STANDING_SELLER_CREATION_CODE, encodeAbiParameters([{ type: 'address' }], [key])]);
  return lc(getContractAddress({ opcode: 'CREATE2', from: DETERMINISTIC_DEPLOYER, salt, bytecode: initCode })) as Address;
}

export const SHOWN_FILE = 'publish-shown.json';
const SHOWN_KEPT = 20;
const UTC_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
export type Shown = { hash: string; offerId: string; expiresAt: string; replace: boolean };

function shownLines(folder: string): Shown[] {
  try {
    const kept: J = JSON.parse(readFileSync(join(folder, SHOWN_FILE), 'utf8'));
    const is = (value: unknown, shape: RegExp) => typeof value === 'string' && shape.test(value);
    return (kept as J[]).filter((r) => is(r?.hash, /^0x[0-9a-f]{64}$/) && is(r.offerId, OFFER_ID) && is(r.expiresAt, UTC_SECONDS) && typeof r.replace === 'boolean');
  } catch {
    return [];
  }
}

function keepShown(folder: string, line: Shown): void {
  try {
    writeWhole(join(folder, SHOWN_FILE), `${JSON.stringify([...shownLines(folder).filter((r) => r.hash !== line.hash), line].slice(-SHOWN_KEPT), null, 2)}\n`, 0o644);
  } catch {
  }
}

export function flagDifferences(shown: Shown, given: { offerId: string | undefined; usedOfferId: string; expiresAt: string | undefined; replace: boolean }): string[] {
  const out: string[] = [];
  if (given.usedOfferId !== shown.offerId) out.push(given.offerId === undefined ? `--offer-id is missing: the preview printed --offer-id ${shown.offerId}, and without it the offer is ${given.usedOfferId}` : `--offer-id is ${given.offerId}, and the preview printed --offer-id ${shown.offerId}`);
  if (given.expiresAt !== shown.expiresAt) out.push(given.expiresAt === undefined ? `--expires is missing: the preview printed --expires ${shown.expiresAt}` : `--expires is ${given.expiresAt}, and the preview printed --expires ${shown.expiresAt}`);
  if (given.replace !== shown.replace) out.push(shown.replace ? '--replace is missing: the preview printed it' : '--replace is given, and the preview did not print it');
  return out;
}

const shellText = (s: string): string => (/^[A-Za-z0-9_@+:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

function commandWith(c: Call, own: string[]): string {
  const replaced = ['--offer-id', '--expires', '--expect', '--replace', '--preview', '--revoke'];
  const others = [...c.flags].filter(([flag]) => !replaced.includes(flag)).flatMap(([flag, value]) => (flag === '--test-world' ? [flag] : [flag, shellText(value)]));
  return ['node', shellText(process.argv[1] ?? 'setup.mjs'), 'publish', ...others, ...own].join(' ');
}

export const entryOf = (r: StandingRecord) => ({ chainId: r.chainId, seller: r.seller, key: r.key, salt: r.salt, template: r.template, signature: r.signature });

export const liveRecords = (state: State, nowMs: number): StandingRecord[] => (state.standing ?? []).filter((r) => !r.revokeSignedAt && nowMs < Date.parse(r.template.expiresAt));
export const listedRecords = (state: State, nowMs: number): StandingRecord[] => liveRecords(state, nowMs).filter((r) => !r.replacedAt);

export function exampleOf(template: StandingOffer, seller: Address, createdAt: Timestamp): { fill: TakeFill; terms: CommitmentTerms; id: Hex32 } {
  const fill: TakeFill = { buyer: EXAMPLE_BUYER, buyerPaymentAddress: EXAMPLE_BUYER, buyerEncryptionPublicKey: EXAMPLE_KEY, nonceSeed: ZERO_SALT, createdAt };
  const terms = takeTerms(template, fill, seller);
  return { fill, terms, id: commitmentId(terms) };
}

export async function revocationOf(key: Hex, r: StandingRecord): Promise<{ templateHash: Hex32; to: Address; data: Hex }> {
  const th = templateHash(r.template);
  const keySignature = await privateKeyToAccount(key).signTypedData({ domain: { ...STANDING_SELLER_DOMAIN, chainId: r.chainId, verifyingContract: r.seller }, types: { Revoke: [{ name: 'templateHash', type: 'bytes32' }] }, primaryType: 'Revoke', message: { templateHash: th } });
  const data = encodeFunctionData({ abi: [{ type: 'function', name: 'revoke', stateMutability: 'nonpayable', inputs: [{ name: 'templateHash', type: 'bytes32' }, { name: 'keySignature', type: 'bytes' }], outputs: [] }], functionName: 'revoke', args: [th, keySignature] });
  return { templateHash: th, to: r.seller, data };
}

const deployLine = (key: Address, seller: Address) => ({
  step: 'deploy', ok: true, to: DETERMINISTIC_DEPLOYER, data: concat([ZERO_SALT, STANDING_SELLER_CREATION_CODE, encodeAbiParameters([{ type: 'address' }], [key])]), seller,
  detail: `A revocation sent to ${seller} before it has code changes nothing, and its receipt still says success. Only when cast code ${seller} prints 0x, send this transaction first, alone, from any account with ETH: it deploys the contract with your key and gives its sender no power. Never send it when the address has code: a second deployment fails and burns its gas.`,
});

const revokeLine = (rev: { templateHash: Hex32; to: Address; data: Hex }, r: StandingRecord) => ({
  step: 'revoke', ok: true, offerId: r.template.offerId, templateHash: rev.templateHash, chainId: r.chainId, to: rev.to, data: rev.data,
  detail: `Send this transaction from any account with ETH on chain ${r.chainId}, for example with cast send ${rev.to} ${rev.data.slice(0, 10)}...: the key signed it, so the sender gains nothing. It works once the contract has code: the first take deploys it, or the deploy line does. Until it is sent, the template can be taken until ${r.template.expiresAt}; a funded take still settles by its terms.`,
});

function writeCard(state: State, records: StandingRecord[], dropped: string[] = []): string {
  const card = state.card!;
  mkdirSync(card, { recursive: true });
  let was: J = {};
  try {
    was = JSON.parse(readFileSync(join(card, CARD_FILE), 'utf8'));
  } catch {
  }
  const ids = new Set([...records.map((r) => r.template.offerId), ...dropped]);
  const kept = Array.isArray(was?.offers) ? was.offers.filter((o: J) => !ids.has(o?.id)) : [];
  const { status: _status, ...rest } = was && typeof was === 'object' && !Array.isArray(was) ? was : ({} as J); // eslint-disable-line @typescript-eslint/no-unused-vars
  const seller = records[0]?.seller ?? (state.standing ?? [])[0]?.seller;
  const offers = [...kept, ...records.map((r) => ({ id: r.template.offerId, description: plain(r.template.terms.deliverable?.description, 500), standing: entryOf(r) }))];
  const next = { ...rest, type: 'crow-agent', name: rest.name ?? state.name, ...(seller && offers.some((o: J) => o.standing) ? { seller } : {}), testTokensOnly: true, offers };
  if (!offers.some((o: J) => o.standing)) delete (next as J).seller;
  const file = join(card, CARD_FILE);
  writeWhole(file, `${JSON.stringify(next, null, 2)}\n`, 0o644);
  return file;
}

const ON_DECISION = 'on_decision: one finished file serves every buyer, so it commits no key to any of them. The adjudicator that accepts makes each buyer\'s key, and nothing on chain checks it. A buyer that wants a committed key asks for work made for it.';

function previewLine(c: Call, seller: Address, holding: string, file: boolean): Record<string, unknown> {
  return {
    step: 'preview',
    sends: [
      { to: c.operators, what: 'reads only: the discovery document, the club, the adjudicators, the settlement time, and whether the seller contract holds a mandate.' },
      ...(file ? [{ to: c.operators[0], what: "the finished work, sealed: the ciphertext, once. It names no address. Its size and SHA-256 become public with the template; its content only to the deal's adjudicators and each buyer." }] : []),
      { to: c.operators[0], what: `the faucet grant: the seller contract's address ${seller} and ${holding}, the one holding address every grant of this folder names. A mandate for the contract becomes public, and a mint of one base unit on the chain.` },
    ],
    public: `The template, in the card file you publish: its terms, the payout address, the key's address and the seller contract's address ${seller}, the one address every take of it names, which links those deals to one another.`,
    onChain: 'nothing: the first take deploys the seller contract. This step needs no ETH.',
    money: 'Test tokens only: nothing here is real money.',
  };
}

async function mandate(c: Call, reader: { trusted: J; sources(): string[] }, seller: Address, holding: string, clubId: string): Promise<number> {
  const end = async (): Promise<number> => {
    try {
      const list = await reader.trusted(`/v1/agents/${seller}`, (x: J) => x.mandates ?? []);
      const ends = (list as J[]).filter((x) => x?.clubId === clubId && Array.isArray(x?.scope?.roles) && x.scope.roles.includes('seller')).map((x) => Date.parse(x.scope.expiresAt)).filter(Number.isFinite);
      return ends.length ? Math.max(...ends) : 0;
    } catch (e) {
      if (/not_found|disagree/.test((e as Error).message)) return 0;
      throw e;
    }
  };
  const before = await end();
  const res = await fetch(`${c.operators[0]}/v1/faucet`, { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ address: seller, amount: '1', paymentAddress: holding }), signal: AbortSignal.timeout(120_000) });
  const raw: J = await res.json().catch(() => ({}));
  const answer: J = res.ok ? takeIn('POST /v1/faucet', raw) : raw;
  if (!res.ok) {
    if (before > Date.now()) return before;
    throw withWords(new Error(`the faucet refused the seller contract's mandate (${problem(res.status, answer)})`), theirWords(new URL(c.operators[0]!).host, answer?.detail));
  }
  for (const stop = Date.now() + (c.testWorld ? 30_000 : 90_000); ; await new Promise((r) => setTimeout(r, c.testWorld ? 300 : 3000))) {
    const now = await end();
    if (now > before || (now > Date.now() && before === 0)) return now;
    if (Date.now() > stop) throw new Error(`the faucet granted the mandate, and the operators do not both list it after ${c.testWorld ? 30 : 90} s`);
  }
}

function marker(c: Call): void {
  const file = join(c.folder, FILES.marker);
  if (!existsSync(file)) {
    const now = Date.now();
    writeWhole(file, `${JSON.stringify({ step: 'marker', startedAt: new Date(now).toISOString(), startedAtMs: now, operators: c.operators, by: 'publish' })}\n`, 0o644);
  }
  c.note({ step: 'marker', file, detail: 'The standing offer starts: the next requests are the first that name this folder to the operators.' });
}

export async function publish(c: Call): Promise<number> {
  const state = readState(c.folder);
  if (!state || !state.payout || !state.address) {
    c.say({ step: 'publish', ok: false, detail: `${c.folder} has no finished ${FILES.state}: run the seller command first. Nothing was sent.` });
    return 1;
  }
  if (state.sells !== 'template' || !state.work) {
    c.say({ step: 'publish', ok: false, detail: "This folder sells Crow's sample: publish makes a standing offer of a folder that sells from a template (seller --template). Nothing was sent." });
    return 1;
  }
  const offerId = c.flags.get('--offer-id') ?? state.name;
  if (!OFFER_ID.test(offerId)) throw new Error('--offer-id takes 1 to 80 letters, digits, dots, hyphens and underscores: the card\'s offer ID. Nothing was sent');
  const given = c.flags.get('--expires');
  if (given !== undefined && !(UTC_SECONDS.test(given) && Number.isFinite(Date.parse(given)))) throw new Error('--expires takes a UTC time in whole seconds, such as 2027-01-31T00:00:00Z. Nothing was sent');
  const modes = ['--preview', '--replace', '--revoke'].filter((f) => c.flags.has(f));
  if (modes.length > 1) throw new Error(`give one of ${modes.join(', ')}. Nothing was sent`);
  if (c.flags.has('--preview')) return run(c, state, offerId, given);
  return locked(c.folder, 0, () => run(c, state, offerId, given));
}

async function run(c: Call, state: State, offerId: string, given: string | undefined): Promise<number> {
  const preview = c.flags.has('--preview');
  const nothing = preview ? 'Nothing was sent.' : 'Nothing was signed or sent.';
  const failed = (await runChecks(c.folder)).filter((r) => !r.ok);
  if (failed.length) {
    for (const r of failed) c.say({ step: 'check', ...r });
    c.say({ step: 'publish', ok: false, detail: `The check fails (${failed.map((r) => r.check).join(', ')}): fix it, then run check. ${nothing}` });
    return 1;
  }
  const { reader, pin } = await pinnedReader(c, nothing);
  if (!pin.chain) throw new Error(`a standing offer needs a chain, and these operators serve ${plain(pin.token.symbol, 20)} on SimChain. ${nothing}`);
  const key = readKey(c.folder);
  const keyAddress = addressOf(key) as Address;
  const seller = sellerAddressOf(keyAddress);
  const holding = holdingAddressOf(key);
  const chainId = pin.domain.chainId;
  const now = await reader.settlementNow();
  const local = Date.now();
  const rules = lc(pin.domain.verifyingContract) as Address;
  const mine = (r: StandingRecord) => r.template.offerId === offerId && r.chainId === chainId && r.key === keyAddress && lc(r.template.rules) === rules;
  const live = liveRecords(state, local).filter(mine);

  if (c.flags.has('--revoke')) {
    const unexpired = (state.standing ?? []).filter((r) => mine(r) && local < Date.parse(r.template.expiresAt));
    if (unexpired.length === 0) {
      c.say({ step: 'publish', ok: false, offerId, detail: `No live template of the offer ${offerId} is in ${FILES.state}: nothing to revoke. Nothing was sent.` });
      return 1;
    }
    c.say(deployLine(keyAddress, seller));
    for (const r of unexpired) {
      c.say(revokeLine(await revocationOf(key, r), r));
      r.revokeSignedAt ??= iso(Date.now());
    }
    writeState(c.folder, state);
    const card = writeCard(state, listedRecords(state, local), [offerId]);
    c.say({ step: 'publish', ok: true, offerId, revoked: 'signed, not sent', card, detail: `The card no longer lists the offer ${offerId}: publish it again on your site. Nothing was sent.` });
    return 0;
  }

  const { discovered } = await pinnedSeller(c.operators, key);
  const config = loadConfig(join(c.folder, FILES.configuration));
  const clubId = String(config.clubId ?? discovered.clubId);
  const adjudicators = (config.adjudicators ?? discovered.adjudicators) as { primary: string; fallback: string; appeal: string };
  const registration = await reader.registration(adjudicators.primary);
  const rulebookHash = await reader.rulebookHash(clubId);
  const createdAt = iso(Math.floor(now / 1000) * 1000);
  const built = acceptanceFor(config, JSON.parse(readFileSync(join(c.folder, FILES.template), 'utf8')), {}, undefined);
  const terms = publicOfferTerms({ template: 'checks-only', clubId, seller, buyer: { address: EXAMPLE_BUYER, encryptionPublicKey: EXAMPLE_KEY }, sellerPayoutAddress: state.payout!.address, adjudicators, price: { token: pin.token.id, amount: state.work!.price }, deliverable: built.deliverable, checks: built.acceptance.deterministicChecks, timing: config.timing }, registration, rulebookHash, createdAt, ZERO_SALT) as CommitmentTerms;
  const ready = readyPath(c.folder, state.work!.format);
  const file = existsSync(ready) ? readWorkFile(ready, false) : undefined;
  if (file && !file.bytes) throw new Error(`${ready} ${file.problem ?? 'cannot be read'}. ${nothing}`);

  const liveOne = (records: StandingRecord[]) => records.filter((r) => !r.replacedAt).at(-1);
  const keep = !c.flags.has('--replace') ? liveOne(live) : undefined;
  const fileSha = file?.bytes ? `sha256:${createHash('sha256').update(file.bytes).digest('hex')}` : undefined;
  const drifted = keep !== undefined && (jcs({ rules, terms: templateFrom(terms, { rules, expiresAt: keep.template.expiresAt, offerId }).terms }) !== jcs({ rules: lc(keep.template.rules), terms: keep.template.terms }) || fileSha !== keep.template.delivery?.plaintextSha256);
  const driftAdvice = drifted ? { advice: `This folder's terms or finished work changed since the live template ${templateHash(keep!.template)} was signed, and it is kept as it was. Run publish --replace to sign the folder's current template.` } : {};
  const expiresAt = (given ?? iso(Math.floor(local / 1000) * 1000 + MANDATE_DAYS * 86_400_000)) as Timestamp;
  if (!keep && !(Date.parse(expiresAt) > local)) throw new Error(`--expires ${expiresAt} is not after this machine's time ${iso(local)}: no buyer could take the template. ${nothing}`);
  if (!preview && Math.abs(now - local) > CLOCK_SKEW_MS) throw new Error(`the operators' time ${iso(now)} and this machine's ${iso(local)} differ by more than ${CLOCK_SKEW_MS / 60_000} minutes: a template's dates count from them. Set this machine's clock, or name other operators. ${nothing}`);
  const shownTemplate = keep?.template ?? templateFrom(terms, { rules, expiresAt, offerId });
  const hashOf = (id: string, t: StandingOffer, sha: string | undefined) => keccak256(stringToBytes(jcs({ chainId, rules, seller, key: keyAddress, offerId: id, expiresAt: t.expiresAt, terms: t.terms, file: sha ?? null })));
  const shownHash = hashOf(offerId, shownTemplate, keep ? keep.template.delivery?.plaintextSha256 : fileSha);
  const finished = keep ? keep.template.delivery !== undefined : !!file;
  const shown = exampleOf(shownTemplate, seller, createdAt).terms;
  const expect = c.flags.get('--expect');
  if (preview || (!keep && expect === undefined)) {
    const approve = ['--offer-id', offerId, '--expires', shownTemplate.expiresAt, '--expect', shownHash, ...(c.flags.has('--replace') ? ['--replace'] : [])].join(' ');
    if (!keep) keepShown(c.folder, { hash: shownHash, offerId, expiresAt: shownTemplate.expiresAt, replace: c.flags.has('--replace') });
    c.say({ ...previewLine(c, seller, holding, !keep && !!file), offerId, seller, key: keyAddress, expiresAt: shownTemplate.expiresAt, ...(keep ? { kept: templateHash(keep.template), ...driftAdvice } : { approve, next: `Show the person the example: every take is these terms with the buyer's own fields, binding until ${shownTemplate.expiresAt}. On their yes, run publish again with: ${approve}` }), ...(file ? { file: { path: ready, bytes: file.bytes!.length } } : { delivery: 'work done after funding: deliver delivers each take' }), example: finished ? { ...shown, settlement: { ...shown.settlement, release: 'on_decision' } } : shown, ...(finished ? { release: ON_DECISION } : {}), sent: 'nothing: nothing is signed or sent before the person approves the example.' });
    return preview ? 0 : 3;
  }
  if (expect !== undefined && expect !== shownHash) {
    const line = shownLines(c.folder).find((r) => r.hash === expect);
    const differs = line ? flagDifferences(line, { offerId: c.flags.get('--offer-id'), usedOfferId: offerId, expiresAt: given, replace: c.flags.has('--replace') }) : [];
    if (!keep || differs.length) {
      const id = line?.offerId ?? offerId;
      const replace = line?.replace ?? c.flags.has('--replace');
      const wouldKeep = replace ? undefined : liveOne((state.standing ?? []).filter((r) => !r.revokeSignedAt && local < Date.parse(r.template.expiresAt) && r.offerId === id && r.chainId === chainId && r.key === keyAddress && lc(r.template.rules) === rules));
      const would = line && (wouldKeep ? hashOf(id, wouldKeep.template, wouldKeep.template.delivery?.plaintextSha256) : Date.parse(line.expiresAt) > local ? hashOf(id, templateFrom(terms, { rules, expiresAt: line.expiresAt as Timestamp, offerId: id }), fileSha) : undefined);
      const works = line !== undefined && would === expect;
      const again = commandWith(c, ['--offer-id', id, ...(wouldKeep ? ['--preview'] : replace ? ['--replace'] : [])]);
      const run = works ? commandWith(c, ['--offer-id', id, '--expires', line.expiresAt, '--expect', line.hash, ...(line.replace ? ['--replace'] : [])]) : again;
      const changed = "the operators' answers or this folder changed since";
      const seeAgain = 'Run the command in "run" to see the template again';
      const why = !line
        ? `no preview in this folder printed that --expect, so the hash is mistyped, or another folder or an earlier setup.mjs printed it${given === undefined ? '. --expires is missing too: the approve line carries it' : ''}. ${seeAgain}`
        : works ? `${differs.join('; ')}. The command in "run" has the flags shown. It signs that template, so run it only on the person's yes to that example`
          : !wouldKeep && Date.parse(line.expiresAt) <= local ? `${differs.join('; ')}. And the printed --expires ${line.expiresAt} has passed, so that approve signs nothing now. ${seeAgain}`
            : `${differs.length ? `${differs.join('; ')}. With the printed flags the template still differs: ` : ''}${changed}. ${seeAgain}`;
      c.say({ step: 'publish', ok: false, offerId, detail: `the template is not the one shown (--expect ${plain(expect, 80)}; it is ${shownHash} now): ${why}. ${nothing}`, run });
      return 1;
    }
  }
  let record: StandingRecord;
  if (keep) {
    record = keep;
  } else {
    c.say(previewLine(c, seller, holding, !!file));
    marker(c);
    let delivery: StandingDeliveryBody | undefined;
    if (file) {
      const sealed = await seal(file.bytes!);
      const stored: J = await reader.call('POST', '/v1/ciphertext', sealed.ciphertext, c.operators[0]);
      const sha = `sha256:${createHash('sha256').update(sealed.ciphertext).digest('hex')}`;
      if (stored?.id !== sha || stored?.bytes !== sealed.ciphertext.length || typeof stored?.uri !== 'string' || new URL(stored.uri).origin !== new URL(c.operators[0]!).origin) throw new Error(`operator 1 did not store the ciphertext as ${sha} on its own origin. Nothing was signed`);
      const back = new Uint8Array(await (await fetch(stored.uri, { redirect: 'error', signal: AbortSignal.timeout(30_000) })).arrayBuffer());
      if (`sha256:${createHash('sha256').update(back).digest('hex')}` !== sha) throw new Error(`the store does not serve the ciphertext at ${plain(stored.uri, 200)}. Nothing was signed`);
      const a = terms.adjudication;
      const recipients = await Promise.all([a.adjudicator, a.fallbackAdjudicator, a.appealAdjudicator].map(async (x) => ({ recipient: x as Address, publicKey: (await reader.registration(x)).encryptionPublicKey })));
      delivery = { ciphertext: { uri: stored.uri, sha256: sha, bytes: sealed.ciphertext.length, cipher: 'aes-256-gcm' }, plaintextSha256: sealed.plaintextSha256, plaintextMime: state.work!.format, encryptedKeys: wrapKeyForRecipients(sealed.key, recipients), submittedAt: createdAt } as StandingDeliveryBody;
      c.say({ step: 'publish', ok: true, stored: stored.uri, bytes: sealed.ciphertext.length, detail: 'The finished work is stored, sealed, once: every take of this template is delivered with it.' });
    }
    const template = templateFrom(terms, { rules, expiresAt, offerId, ...(delivery ? { delivery } : {}) });

    const signature = await privateKeyToAccount(key).sign({ hash: templateDigest(template, seller, chainId) });
    record = { offerId, chainId, seller, key: keyAddress, salt: ZERO_SALT, template, signature, publishedAt: iso(Date.now()) };
    const example = exampleOf(template, seller, createdAt);
    if (!(await recoversFrom(templateDigest(template, seller, chainId), signature, keyAddress))) throw new Error('the template\'s signature does not recover to the folder\'s key. Nothing was sent');
    const take = parseCommitment({ ...example.terms, id: example.id, signatures: { seller: encodeStandingSignature(TAKE, template, signature, example.fill), buyer: `0x${'00'.repeat(65)}` } });
    if (!take.ok) throw new Error(`a take of the template does not pass the API's commitment schema: ${plain(take.error.detail, 300)}. Nothing more was sent`);
    const d = standingDeliveryFor(template, example.id);
    if (d && !parseDelivery({ ...d, signature: encodeStandingSignature(STANDING_DELIVERY, template, signature, example.fill) }).ok) throw new Error("the template's standing delivery does not pass the API's delivery schema. Nothing more was sent");
    for (const old of live) old.replacedAt = record.publishedAt;
    state.standing = [...(state.standing ?? []), record];
    state.steps['publish'] ??= record.publishedAt;
    writeState(c.folder, state);
    c.say({ step: 'template', ok: true, offerId, templateHash: templateHash(template), seller, key: keyAddress, expiresAt, offsets: template.terms.timing, ...(delivery ? { delivery: { plaintextSha256: delivery.plaintextSha256, plaintextMime: delivery.plaintextMime, bytes: delivery.ciphertext.bytes } } : { delivery: 'work done after funding: deliver delivers each take' }), example: example.terms, exampleId: example.id, detail: `One take filled by a placeholder buyer at ${createdAt}, as the seller contract's termsOf builds it: every take is these terms with the buyer's own address, key and time, its dates counted from its createdAt. The key signed this template; it binds every take until ${expiresAt}.` });
    for (const old of live) c.say(revokeLine(await revocationOf(key, old), old));
  }

  const card = writeCard(state, listedRecords(state, local));
  if (keep) marker(c);
  let until: number;
  try {
    until = await mandate(c, reader as J, seller, holding, clubId);
  } catch (e) {
    c.say({ step: 'publish', ok: false, offerId, card, detail: `${plain((e as Error).message, 400)}. The template is signed and the card is written; until the contract holds a mandate, the operators refuse its takes. Run publish again: it keeps the template and asks the faucet again.` });
    return 1;
  }
  record.mandateUntil = iso(until);
  writeState(c.folder, state);
  const short = Date.parse(record.template.expiresAt) > until;
  c.say({
    step: 'publish', ok: true, offerId, seller, key: keyAddress, card, templateHash: templateHash(record.template), expiresAt: record.template.expiresAt, mandateUntil: iso(until), kept: keep !== undefined, ...driftAdvice,
    ...(short ? { advice: `The template lasts past the mandate's end, ${iso(until)}: the operators admit its takes only while the mandate lasts. Run publish again before then; it renews the mandate and keeps the template.` } : {}),
    detail: `Publish ${card} on your own site as agent.json, or its JSON in a <script type="application/json" id="crow-agent"> block of a page. A buyer takes the offer ${offerId} with take.mjs (https://crow.direct/ref/take.txt); the first take deploys the seller contract ${seller}. ${record.template.delivery ? 'Every take is delivered with the finished work, with nothing running here.' : 'Run deliver after each take is funded, or on its schedule: it delivers the work of each take of this contract.'}`,
  });
  return 0;
}
