import type { Address } from 'viem';
import { LookupLimiter, makeCode, normalizeCode, showCode, visitorOf, walletWords } from './codes.ts';
import { b64urlToBytes, publicKeyFromSpki } from './webauthn.ts';

export const REGISTRATION_LIFE_S = 30 * 60;
const MAX_OPEN = 2_000;
const MAX_PASSKEYS = 20_000;
const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,1400}$/;
const WALLET = /^0x[0-9a-fA-F]{40}$/;

export const UNKNOWN_CODE = 'This owner code is not known, has expired or was already used. Register again: ask Crow for the register link.';
export const UNKNOWN_PASSKEY = 'This passkey is not registered with Crow yet. Choose "Create a passkey" to register a new one.';
export const NOT_REGISTERED_FOR_SETUP = 'This passkey is not the one registered as the owner. Register it first: ask Crow for the register link, then ask for the setup again.';
export const SETUP_NEEDS_REGISTERED = 'This setup uses the passkey you registered as the owner. Choose that passkey when your device asks.';

export interface Registration {
  code: string;
  wallet: Address;
  expiresAt: number;
}

export interface StoredPasskey {
  x: string;
  y: string;
  wallet: Address;
}

export interface RegisterStore {
  registrations?: { initial: Registration[]; save(code: string, r: Registration | null): void };
  passkeys?: { initial: Array<[string, StoredPasskey]>; save(id: string, p: StoredPasskey): void };
}

export type Key = { x: bigint; y: bigint };

export class OwnerRegistry {
  private readonly open_ = new Map<string, Registration>();
  private readonly keys = new Map<string, StoredPasskey>();
  private readonly store: RegisterStore;
  private readonly now: () => number;

  constructor(store: RegisterStore = {}, now: () => number = () => Math.floor(Date.now() / 1000)) {
    this.store = store;
    this.now = now;
    for (const r of store.registrations?.initial ?? []) this.open_.set(r.code, r);
    for (const [id, p] of store.passkeys?.initial ?? []) this.keys.set(id, p);
  }

  remember(credentialId: string, key: Key, wallet: Address): void {
    if (!CREDENTIAL_ID.test(credentialId)) throw new RangeError('The passkey answer has no usable ID. Try again in Chrome or Safari.');
    const known = this.keys.get(credentialId);
    const entry: StoredPasskey = { x: `0x${key.x.toString(16)}`, y: `0x${key.y.toString(16)}`, wallet: wallet.toLowerCase() as Address };
    if (known) {
      if (known.x !== entry.x || known.y !== entry.y) throw new RangeError('This passkey ID is already registered with another key. Create a new passkey.');
      return;
    }
    if (this.keys.size >= MAX_PASSKEYS) throw new RangeError('Crow cannot register more passkeys right now. Nothing changed. Try again later.');
    this.keys.set(credentialId, entry);
    this.store.passkeys?.save(credentialId, entry);
  }

  known(credentialId: unknown): { key: Key; wallet: Address } | null {
    if (typeof credentialId !== 'string' || !CREDENTIAL_ID.test(credentialId)) return null;
    const p = this.keys.get(credentialId);
    return p ? { key: { x: BigInt(p.x), y: BigInt(p.y) }, wallet: p.wallet } : null;
  }

  open(wallet: Address): Registration {
    if (!WALLET.test(wallet)) throw new RangeError('not a wallet address');
    this.sweep();
    if (this.open_.size >= MAX_OPEN) throw new RangeError('Too many registrations are waiting right now. Nothing changed. Try again in a few minutes.');
    let code = makeCode();
    while (this.open_.has(code)) code = makeCode();
    const r: Registration = { code, wallet: wallet.toLowerCase() as Address, expiresAt: this.now() + REGISTRATION_LIFE_S };
    this.open_.set(code, r);
    this.store.registrations?.save(code, r);
    return r;
  }

  claim(input: unknown): Registration | null {
    const code = typeof input === 'string' ? normalizeCode(input) : null;
    if (!code) return null;
    const r = this.open_.get(code);
    if (!r) return null;
    this.open_.delete(code);
    this.store.registrations?.save(code, null);
    return r.expiresAt > this.now() ? r : null;
  }

  private sweep(): void {
    const t = this.now();
    for (const [code, r] of this.open_) if (r.expiresAt <= t) { this.open_.delete(code); this.store.registrations?.save(code, null); }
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
  limiter?: LookupLimiter;
  log?: (line: string) => void;
}

function send(code: number, json: unknown): Response {
  return new Response(JSON.stringify(json), { status: code, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

export function registerRoutes(deps: RegisterDeps): (req: Request, client: string) => Promise<Response | null> {
  const limiter = deps.limiter ?? new LookupLimiter();
  const log = deps.log ?? ((line: string) => console.log(new Date().toISOString(), line));
  return async (req, client) => {
    const path = new URL(req.url).pathname;
    if (req.method !== 'POST' || (path !== '/owner/register' && path !== '/owner/claim')) return null;
    const input = JSON.parse(await req.text()) as Record<string, unknown>;
    if (path === '/owner/register') {
      let wallet: Address;
      if (typeof input['publicKey'] === 'string') {
        const key = publicKeyFromSpki(b64urlToBytes(input['publicKey']));
        wallet = await deps.walletOf(key);
        deps.registry.remember(String(input['credentialId'] ?? ''), key, wallet);
      } else {
        const k = deps.registry.known(input['credentialId']);
        if (!k) return send(404, { type: 'not_found', detail: UNKNOWN_PASSKEY });
        wallet = k.wallet;
      }
      const r = deps.registry.open(wallet);
      log(`owner registration opened for wallet ${r.wallet}, expires ${r.expiresAt}`);
      return send(201, { code: showCode(r.code), passkeyName: walletWords(r.wallet), expiresAt: r.expiresAt });
    }
    const who = visitorOf(client);
    limiter.check(who);
    const r = deps.registry.claim(input['code']);
    if (!r) {
      limiter.miss(who);
      return send(404, { type: 'not_found', detail: UNKNOWN_CODE });
    }
    log(`owner registration read for wallet ${r.wallet}`);
    return send(200, { wallet: r.wallet, passkeyName: walletWords(r.wallet) });
  };
}
