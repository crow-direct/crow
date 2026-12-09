import type { Address } from 'viem';
import type { OwnerRegistry } from './register.ts';
import { checkLink } from './request.ts';
import { b64urlToBytes, verifyAssertion } from './webauthn.ts';

export const UNSIGNED_FUND = 'This vault takes added funds only through a link its agent opened, which shows a sentence to check. Ask the agent for a new link. Nothing was charged.';
export const NOT_OWNER_PASSKEY = 'This passkey is not the one registered as the owner of this vault. Nothing was charged.';
export const FUND_NOT_SIGNED = 'The passkey did not approve this payment. Nothing was charged. Try again.';
export const FUND_STALE = 'This page waited too long. Nothing was charged. Reload it and try again.';
export const FUND_MISMATCH = 'This payment does not match the request. Nothing was charged.';
export const OWNER_UNREAD = 'Crow could not check who owns this vault right now. Nothing was charged. Try again in a minute.';
export const NOT_FUND_CODE = 'This code is not a request to add funds. Nothing was charged.';

const CHALLENGE_LIFE_S = 5 * 60;
const MAX_CHALLENGES = 5_000;
const TICKET_LIFE_S = 15 * 60;

export interface FundGateDeps {
  registry: OwnerRegistry;
  isVault(vault: Address): Promise<boolean>;
  principalOf(vault: Address): Promise<Address>;
}

export class FundGate {
  private readonly challenges = new Map<string, { code: string; expiresAt: number }>();
  private readonly tickets = new Map<string, { vault: string; usd: string; expiresAt: number }>();
  private readonly d: FundGateDeps;

  constructor(d: FundGateDeps) {
    this.d = d;
  }

  async ownerOf(vault: string): Promise<Address | null> {
    if (!/^0x[0-9a-fA-F]{40}$/.test(vault)) return null;
    try {
      if (!(await this.d.isVault(vault as Address))) return null;
      const p = (await this.d.principalOf(vault as Address)).toLowerCase() as Address;
      return this.d.registry.owns(p) ? p : null;
    } catch {
      throw new RangeError(OWNER_UNREAD);
    }
  }

  challenge(code: string): string {
    const t = this.d.registry.now();
    for (const [c, v] of this.challenges) if (v.expiresAt <= t) this.challenges.delete(c);
    if (this.challenges.size >= MAX_CHALLENGES) throw new RangeError('Too many payments are starting right now. Nothing was charged. Try again in a few minutes.');
    const c = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    this.challenges.set(c, { code, expiresAt: t + CHALLENGE_LIFE_S });
    return c;
  }

  ticket(vault: string, usd: string): string {
    const t = this.d.registry.now();
    for (const [k, v] of this.tickets) if (v.expiresAt <= t) this.tickets.delete(k);
    if (this.tickets.size >= MAX_CHALLENGES) this.tickets.delete(this.tickets.keys().next().value!);
    const k = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    this.tickets.set(k, { vault: vault.toLowerCase(), usd, expiresAt: t + TICKET_LIFE_S });
    return k;
  }

  takeTicket(ticket: unknown, vault: string, usd: unknown): boolean {
    if (typeof ticket !== 'string') return false;
    const v = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    return Boolean(v && v.vault === vault.toLowerCase() && v.usd === usd && v.expiresAt > this.d.registry.now());
  }

  async approve(input: Record<string, unknown>, code: string, wallet: Address, origin: string): Promise<void> {
    const challenge = typeof input['challenge'] === 'string' ? input['challenge'] : '';
    const ch = this.challenges.get(challenge);
    this.challenges.delete(challenge);
    if (!ch || ch.code !== code || ch.expiresAt <= this.d.registry.now()) throw new RangeError(FUND_STALE);
    const k = this.d.registry.known(input['credentialId']);
    if (!k || k.wallet.toLowerCase() !== wallet.toLowerCase()) throw new RangeError(NOT_OWNER_PASSKEY);
    const part = (name: string): Uint8Array => {
      const v = input[name];
      if (typeof v !== 'string' || !v || v.length > 20_000) throw new RangeError(FUND_NOT_SIGNED);
      return b64urlToBytes(v);
    };
    const ok = await verifyAssertion(k.key, { authenticatorData: part('authenticatorData'), clientDataJSON: new TextDecoder().decode(part('clientDataJSON')), signature: part('signature') }, challenge, origin);
    if (!ok) throw new RangeError(FUND_NOT_SIGNED);
  }
}

export async function gateCheckout(gate: FundGate, book: { usable(code: string): { code: string; query: string } }, input: Record<string, unknown>, origin: string): Promise<string | null> {
  const wallet = await gate.ownerOf(String(input['vault'] ?? ''));
  const code = typeof input['code'] === 'string' && input['code'] ? input['code'] : null;
  if (!code) {
    if (wallet && !gate.takeTicket(input['ticket'], String(input['vault']), input['usd'])) throw new RangeError(UNSIGNED_FUND);
    return null;
  }
  const found = book.usable(code);
  const c = checkLink(new URLSearchParams(found.query));
  if (c.action !== 'fund') throw new RangeError(NOT_FUND_CODE);
  if (String(input['vault']).toLowerCase() !== c.vault!.toLowerCase() || input['usd'] !== c.usd) throw new RangeError(FUND_MISMATCH);
  if (wallet) await gate.approve(input, found.code, wallet, origin);
  return found.code;
}
