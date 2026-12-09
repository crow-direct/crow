import { verifyMessage, type Address, type Hex } from 'viem';
import { LookupLimiter, makeCode, normalizeCode, passkeyName, showCode, visitorOf } from './codes.ts';
import { cleanLabel } from './labels.ts';
import { b64urlToBytes, publicKeyFromSpki, verifyAssertion, type Assertion } from './webauthn.ts';

export const REGISTRATION_LIFE_S = 30 * 60;
export const TOKEN_MAX_LIFE_S = 24 * 3600;
export const PASSKEY_LIFE_S = 90 * 86_400;
export const USED_LINK_KEPT_S = 86_400;
export const OWNER_LABEL = 'Crow owner';
const CHALLENGE_LIFE_S = 5 * 60;
const MAX_OPEN = 2_000;
const MAX_TOKENS = 1_000;
const MAX_TOKENS_PER_VAULT = 3;
export const MAX_USED_TOKENS = 1_000;
export const MAX_USED_TOKENS_PER_VAULT = 3;
const MAX_BOT_TOKENS_PER_VAULT = 1;
const MAX_CHALLENGES_PER_TOKEN = 3;
const MAX_PASSKEYS_PER_VAULT = 20;
const MAX_CHALLENGES = 5_000;
const MAX_PASSKEYS = 20_000;
const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,1400}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export const UNKNOWN_CODE = 'This owner code is not known, has expired or was already used. Register again: ask Crow for a new register link.';
export const UNKNOWN_PASSKEY = 'This passkey is not registered with Crow yet. Choose "Create a passkey" to register a new one.';
export const NO_TOKEN = 'This register link was not made by Crow, has expired or was already used. Ask Crow for a new register link.';
export const NOT_SIGNED = 'The passkey did not sign this registration. Nothing changed. Try again.';
export const NOT_REGISTERED_FOR_SETUP = 'This passkey is not the one registered as the owner. Register it first: ask Crow for the register link, then ask for the setup again.';
export const OWNERS_FULL = 'Crow cannot take new owners right now: too many passkeys are stored for this vault. Your code still works for 30 minutes. To make room, clear the passkeys that are no longer owners: ssh crow@$CROW_RUNNER sudo -u crow-runner /usr/local/lib/crow/owner.sh prune-passkeys /srv/crow/agents/owner, then deploy again.';
export const SETUP_NEEDS_REGISTERED = 'This setup uses the passkey you registered as the owner. Choose that passkey when your device asks.';

export type Asker = 'owner' | 'bot';
export const tokenMessage = (token: string, asked: Asker, expiresAt: number): string => `Crow owner registration\n${token}\nasked by ${asked}\nexpires ${expiresAt}`;
export const pruneMessage = (vault: string, keep: string[], nonce: string, expiresAt: number): string => `Crow owner passkeys to keep\n${vault.toLowerCase()}\n${[...keep].map((w) => w.toLowerCase()).sort().join(',')}\nnonce ${nonce}\nexpires ${expiresAt}`;

export type Key = { x: bigint; y: bigint };

export interface IssuedToken { issuer: Address; vault: Address; asked: Asker; expiresAt: number; usedAt?: number; passkey?: string }
export interface Registration { code: string; wallet: Address; issuer: Address; vault: Address; credentialId: string; x: string; y: string; expiresAt: number; label?: string }
export interface StoredPasskey { x: string; y: string; wallet: Address; vault: Address; expiresAt: number; label?: string }
export type LinkState = { state: 'open' | 'used' | 'expired'; usedAt?: number; passkey?: string };

export interface RegisterStore {
  tokens?: Array<[string, IssuedToken]>;
  registrations?: Registration[];
  passkeys?: Array<[string, StoredPasskey]>;
  nonces?: Array<[string, number]>;
  save?(key: string, value: IssuedToken | Registration | StoredPasskey | number | null): void;
}

const hexOf = (v: bigint): string => `0x${v.toString(16)}`;

export class OwnersFull extends Error {
  constructor() { super(OWNERS_FULL); }
}

export class OwnerRegistry {
  private readonly tokens = new Map<string, IssuedToken>();
  private readonly open_ = new Map<string, Registration>();
  private readonly keys = new Map<string, StoredPasskey>();
  private readonly challenges = new Map<string, { token: string; expiresAt: number }>();
  private readonly nonces = new Map<string, number>();
  private readonly save: NonNullable<RegisterStore['save']>;
  readonly now: () => number;
  private readonly exempt: Set<string>;

  constructor(store: RegisterStore = {}, now: () => number = () => Math.floor(Date.now() / 1000), crowVaults: string[] = []) {
    this.exempt = new Set(crowVaults.map((v) => v.toLowerCase()));
    this.save = store.save ?? (() => {});
    this.now = now;
    for (const [t, v] of store.tokens ?? []) this.tokens.set(t, v);
    for (const r of store.registrations ?? []) this.open_.set(r.code, r);
    for (const [id, p] of store.passkeys ?? []) this.keys.set(id, p);
    for (const [n, t] of store.nonces ?? []) this.nonces.set(n, t);
  }

  issue(token: string, issuer: Address, vault: Address, expiresAt: number, asked: Asker = 'owner'): void {
    this.sweep();
    const t = this.now();
    if (!TOKEN.test(token)) throw new RangeError('token must be 32 random bytes in base64url.');
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= t || expiresAt > t + TOKEN_MAX_LIFE_S) throw new RangeError(`expiresAt must be a future time at most ${TOKEN_MAX_LIFE_S / 3600} hours ahead, in unix seconds.`);
    if (this.tokens.has(token)) throw new RangeError('This token was issued already.');
    const v: IssuedToken = { issuer: issuer.toLowerCase() as Address, vault: vault.toLowerCase() as Address, asked, expiresAt };
    const same = [...this.tokens.entries()].filter(([, x]) => !x.usedAt && x.vault === v.vault && (x.asked ?? 'owner') === asked).sort((a, b) => a[1].expiresAt - b[1].expiresAt);
    for (const [old] of same.slice(0, Math.max(0, same.length - (asked === 'bot' ? MAX_BOT_TOKENS_PER_VAULT : MAX_TOKENS_PER_VAULT) + 1))) this.drop('owner-token:', this.tokens, old);
    if (!this.exempt.has(v.vault) && [...this.tokens.values()].filter((x) => !x.usedAt && !this.exempt.has(x.vault)).length >= MAX_TOKENS) throw new RangeError('Too many register links are waiting right now. Nothing changed. Try again later.');
    this.tokens.set(token, v);
    this.save(`owner-token:${token}`, v);
  }

  live(token: unknown): IssuedToken | null {
    if (typeof token !== 'string' || !TOKEN.test(token)) return null;
    const v = this.tokens.get(token);
    return v && !v.usedAt && v.expiresAt > this.now() ? v : null;
  }

  linkState(token: unknown): LinkState {
    const v = typeof token === 'string' && TOKEN.test(token) ? this.tokens.get(token) : undefined;
    if (v?.usedAt) return { state: 'used', usedAt: v.usedAt, ...(v.passkey ? { passkey: v.passkey } : {}) };
    return { state: v && v.expiresAt > this.now() ? 'open' : 'expired' };
  }

  challenge(token: unknown): string {
    if (!this.live(token)) throw new RangeError(NO_TOKEN);
    const t = this.now();
    for (const [c, v] of this.challenges) if (v.expiresAt <= t) this.challenges.delete(c);
    if ([...this.challenges.values()].filter((v) => v.token === token).length >= MAX_CHALLENGES_PER_TOKEN) throw new RangeError('This register link has started too many times. Wait five minutes, or ask Crow for a new link.');
    if (this.challenges.size >= MAX_CHALLENGES) throw new RangeError('Too many registrations are starting right now. Nothing changed. Try again in a few minutes.');
    const c = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    this.challenges.set(c, { token: token as string, expiresAt: t + CHALLENGE_LIFE_S });
    return c;
  }

  takeChallenge(challenge: unknown, token: unknown): boolean {
    if (typeof challenge !== 'string') return false;
    const v = this.challenges.get(challenge);
    this.challenges.delete(challenge);
    return Boolean(v && v.token === token && v.expiresAt > this.now());
  }

  known(credentialId: unknown): { key: Key; wallet: Address; label?: string } | null {
    if (typeof credentialId !== 'string' || !CREDENTIAL_ID.test(credentialId)) return null;
    const p = this.keys.get(credentialId);
    return p && p.expiresAt > this.now() ? { key: { x: BigInt(p.x), y: BigInt(p.y) }, wallet: p.wallet, ...(p.label ? { label: p.label } : {}) } : null;
  }

  owns(wallet: string): boolean {
    const w = wallet.toLowerCase();
    const t = this.now();
    for (const p of this.keys.values()) if (p.wallet.toLowerCase() === w && p.expiresAt > t) return true;
    return false;
  }

  open(token: string, wallet: Address, credentialId: string, key: Key, label?: string): Registration {
    this.sweep();
    const issued = this.live(token);
    if (!issued) throw new RangeError(NO_TOKEN);
    if (!CREDENTIAL_ID.test(credentialId)) throw new RangeError('The passkey answer has no usable ID. Try again in Chrome or Safari.');
    const claimed = this.keys.get(credentialId);
    if (claimed && (claimed.x !== hexOf(key.x) || claimed.y !== hexOf(key.y))) throw new RangeError('This passkey ID is already registered with another key. Create a new passkey.');
    const w = wallet.toLowerCase() as Address;
    for (const [c, r] of this.open_) if (r.wallet === w) this.drop('owner-reg:', this.open_, c);
    if (this.open_.size >= MAX_OPEN) throw new RangeError('Too many registrations are waiting right now. Nothing changed. Try again in a few minutes.');
    let code = makeCode();
    while (this.open_.has(code)) code = makeCode();
    const name = label || claimed?.label;
    const r: Registration = { code, wallet: w, issuer: issued.issuer, vault: issued.vault, credentialId, x: hexOf(key.x), y: hexOf(key.y), expiresAt: this.now() + REGISTRATION_LIFE_S, ...(name ? { label: name } : {}) };
    const used: IssuedToken = { ...issued, usedAt: this.now(), ...(name ? { passkey: name } : {}) };
    this.tokens.set(token, used);
    this.save(`owner-token:${token}`, used);
    this.capUsed(used.vault);
    this.open_.set(code, r);
    this.save(`owner-reg:${code}`, r);
    return r;
  }

  claim(input: unknown): Registration | null {
    const code = typeof input === 'string' ? normalizeCode(input) : null;
    if (!code) return null;
    const r = this.open_.get(code);
    if (!r) return null;
    if (r.expiresAt <= this.now()) {
      this.drop('owner-reg:', this.open_, code);
      return null;
    }
    const known = this.keys.get(r.credentialId);
    if (known && (known.x !== r.x || known.y !== r.y)) {
      this.drop('owner-reg:', this.open_, code);
      return null;
    }
    if (!known) {
      this.sweep();
      const fromVault = [...this.keys.values()].filter((p) => p.vault === r.vault).length;
      const others = [...this.keys.values()].filter((p) => !this.exempt.has(p.vault)).length;
      if ((!this.exempt.has(r.vault) && others >= MAX_PASSKEYS) || fromVault >= MAX_PASSKEYS_PER_VAULT) throw new OwnersFull();
    }
    this.drop('owner-reg:', this.open_, code);
    const label = r.label ?? known?.label;
    const p: StoredPasskey = { x: r.x, y: r.y, wallet: r.wallet, vault: r.vault, expiresAt: this.now() + PASSKEY_LIFE_S, ...(label ? { label } : {}) };
    this.keys.set(r.credentialId, p);
    this.save(`passkey:${r.credentialId}`, p);
    return r;
  }

  useNonce(nonce: string, expiresAt: number): void {
    const t = this.now();
    for (const [n, e] of this.nonces) if (e <= t) this.drop('prune-nonce:', this.nonces, n);
    if (!TOKEN.test(nonce)) throw new RangeError('nonce must be 32 random bytes in base64url.');
    if (this.nonces.has(nonce)) throw new RangeError('This request to clear passkeys was used already. Nothing changed.');
    if (this.nonces.size >= MAX_CHALLENGES) throw new RangeError('Too many requests to clear passkeys right now. Nothing changed. Try again in ten minutes.');
    this.nonces.set(nonce, expiresAt);
    this.save(`prune-nonce:${nonce}`, expiresAt);
  }

  prune(vault: Address, keep: string[]): number {
    const v = vault.toLowerCase();
    const wanted = new Set(keep.map((w) => w.toLowerCase()));
    let n = 0;
    for (const [id, p] of this.keys) if (p.vault === v && !wanted.has(p.wallet)) { this.drop('passkey:', this.keys, id); n++; }
    return n;
  }

  private capUsed(vault: Address): void {
    const used = [...this.tokens.entries()].filter(([, x]) => x.usedAt).sort((a, b) => a[1].usedAt! - b[1].usedAt!);
    const mine = used.filter(([, x]) => x.vault === vault);
    for (const [t] of mine.slice(0, Math.max(0, mine.length - MAX_USED_TOKENS_PER_VAULT))) this.drop('owner-token:', this.tokens, t);
    const others = used.filter(([t, x]) => this.tokens.has(t) && !this.exempt.has(x.vault));
    for (const [t] of others.slice(0, Math.max(0, others.length - MAX_USED_TOKENS))) this.drop('owner-token:', this.tokens, t);
  }

  private drop<V>(prefix: string, map: Map<string, V>, key: string): void {
    map.delete(key);
    this.save(`${prefix}${key}`, null);
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, v] of this.tokens) if ((v.usedAt ? v.usedAt + USED_LINK_KEPT_S : v.expiresAt) <= t) this.drop('owner-token:', this.tokens, k);
    for (const [k, v] of this.open_) if (v.expiresAt <= t) this.drop('owner-reg:', this.open_, k);
    for (const [k, v] of this.keys) if (v.expiresAt <= t) this.drop('passkey:', this.keys, k);
  }
}

export function keyForSetup(registry: OwnerRegistry, input: Record<string, unknown>, registered: boolean): Key {
  if (input['credentialId'] !== undefined) {
    const k = registry.known(input['credentialId']);
    if (!k) throw new RangeError(NOT_REGISTERED_FOR_SETUP);
    return k.key;
  }
  if (registered) throw new RangeError(SETUP_NEEDS_REGISTERED);
  if (typeof input['publicKey'] !== 'string' || !input['publicKey']) throw new RangeError('publicKey is missing');
  return publicKeyFromSpki(b64urlToBytes(input['publicKey']));
}

export interface RegisterDeps {
  registry: OwnerRegistry;
  walletOf(key: Key): Promise<Address>;
  holdsBudget(vault: Address, agent: Address): Promise<boolean>;
  limiter?: LookupLimiter;
  log?: (line: string) => void;
}

function send(code: number, json: unknown): Response {
  return new Response(JSON.stringify(json), { status: code, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

const text = (input: Record<string, unknown>, name: string): string => {
  const v = input[name];
  if (typeof v !== 'string' || v.length === 0 || v.length > 20_000) throw new RangeError(`${name} is missing`);
  return v;
};

const PATHS = new Set(['/owner/tokens', '/owner/challenge', '/owner/register', '/owner/claim', '/owner/passkeys/prune', '/owner/link']);

export function registerRoutes(deps: RegisterDeps): (req: Request, client: string, origin: string) => Promise<Response | null> {
  const limiter = deps.limiter ?? new LookupLimiter();
  const log = deps.log ?? ((line: string) => console.log(new Date().toISOString(), line));
  const reg = deps.registry;
  return async (req, client, origin) => {
    const path = new URL(req.url).pathname;
    if (req.method !== 'POST' || !PATHS.has(path)) return null;
    const input = JSON.parse(await req.text()) as Record<string, unknown>;
    if (path === '/owner/tokens') {
      const token = text(input, 'token');
      const agent = text(input, 'agent');
      const vault = text(input, 'vault');
      const expiresAt = Number(input['expiresAt']);
      if (!ADDRESS.test(agent) || !ADDRESS.test(vault)) throw new RangeError('agent and vault must be addresses: 0x followed by 40 hexadecimal characters.');
      const asked = input['asked'] === 'bot' ? 'bot' : input['asked'] === undefined || input['asked'] === 'owner' ? 'owner' : null;
      if (!asked) throw new RangeError('asked must be "owner" or "bot".');
      const ok = await verifyMessage({ address: agent as Address, message: tokenMessage(token, asked, expiresAt), signature: text(input, 'signature') as Hex }).catch(() => false);
      if (!ok) throw new RangeError('The signature does not match the agent address.');
      if (!(await deps.holdsBudget(vault as Address, agent as Address))) throw new RangeError('That agent holds no budget in that vault, so it cannot make register links.');
      reg.issue(token, agent as Address, vault as Address, expiresAt, asked);
      log(`owner register link issued by agent ${agent.toLowerCase()}, expires ${expiresAt}`);
      return send(201, { expiresAt });
    }
    if (path === '/owner/passkeys/prune') {
      const agent = text(input, 'agent');
      const vault = text(input, 'vault');
      const expiresAt = Number(input['expiresAt']);
      const keep = Array.isArray(input['keep']) ? input['keep'].map(String) : null;
      if (!ADDRESS.test(agent) || !ADDRESS.test(vault) || !keep || keep.some((w) => !ADDRESS.test(w))) throw new RangeError('agent, vault and every wallet in keep must be addresses.');
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= reg.now() || expiresAt > reg.now() + 600) throw new RangeError('expiresAt must be within the next 10 minutes, in unix seconds.');
      const nonce = text(input, 'nonce');
      const ok = await verifyMessage({ address: agent as Address, message: pruneMessage(vault, keep, nonce, expiresAt), signature: text(input, 'signature') as Hex }).catch(() => false);
      if (!ok) throw new RangeError('The signature does not match the agent address.');
      if (!(await deps.holdsBudget(vault as Address, agent as Address))) throw new RangeError('That agent holds no budget in that vault, so it cannot clear its passkeys.');
      reg.useNonce(nonce, expiresAt);
      const removed = reg.prune(vault as Address, keep);
      log(`owner passkeys of vault ${vault.toLowerCase()} pruned by agent ${agent.toLowerCase()}: ${removed} removed`);
      return send(200, { removed });
    }
    if (path === '/owner/link') return send(200, reg.linkState(input['token']));
    if (path === '/owner/challenge') return send(200, { challenge: reg.challenge(input['token']) });
    if (path === '/owner/register') {
      const token = input['token'];
      if (!reg.live(token)) return send(403, { type: 'forbidden', detail: NO_TOKEN });
      if (!reg.takeChallenge(input['challenge'], token)) throw new RangeError('This page waited too long. Nothing changed. Reload it and try again.');
      const credentialId = text(input, 'credentialId');
      let key: Key;
      if (typeof input['publicKey'] === 'string') key = publicKeyFromSpki(b64urlToBytes(input['publicKey']));
      else {
        const k = reg.known(credentialId);
        if (!k) return send(404, { type: 'not_found', detail: UNKNOWN_PASSKEY });
        key = k.key;
      }
      const assertion: Assertion = {
        authenticatorData: b64urlToBytes(text(input, 'authenticatorData')),
        clientDataJSON: new TextDecoder().decode(b64urlToBytes(text(input, 'clientDataJSON'))),
        signature: b64urlToBytes(text(input, 'signature')),
      };
      if (!(await verifyAssertion(key, assertion, String(input['challenge']), origin))) return send(400, { type: 'invalid', detail: NOT_SIGNED });
      const label = typeof input['publicKey'] === 'string' ? cleanLabel(input['label'], OWNER_LABEL) : undefined;
      const r = reg.open(token as string, await deps.walletOf(key), credentialId, key, label);
      log(`owner registration opened for wallet ${r.wallet}, issued by agent ${r.issuer}, expires ${r.expiresAt}`);
      return send(201, { code: showCode(r.code), passkeyName: passkeyName(r.wallet, r.code), expiresAt: r.expiresAt, ...(r.label ? { label: r.label } : {}) });
    }
    const who = visitorOf(client);
    limiter.check(who);
    let r: Registration | null;
    try {
      r = reg.claim(input['code']);
    } catch (e) {
      if (e instanceof OwnersFull) return send(503, { type: 'full', detail: OWNERS_FULL });
      throw e;
    }
    if (!r) {
      limiter.miss(who);
      return send(404, { type: 'not_found', detail: UNKNOWN_CODE });
    }
    log(`owner registration read for wallet ${r.wallet}, issued by agent ${r.issuer}`);
    return send(200, { wallet: r.wallet, issuer: r.issuer, passkeyName: passkeyName(r.wallet, r.code) });
  };
}
