import { keccak256, verifyMessage, type Address, type Hex } from 'viem';

const WORDS: readonly (readonly string[])[] = [
  'amber brave calm clever cosy crisp curious daring eager early fancy gentle giant golden happy honest humble jolly keen kind lively lucky merry mighty modest noble patient polite proud quick quiet rapid rosy royal rustic shiny silent silver simple sleepy smart snowy sunny swift tidy tiny upbeat velvet vivid warm wise witty young zesty bold bright cheerful dapper fresh frosty grand nimble playful steady'.split(' '),
  'otter badger beaver bison camel cheetah crane dolphin eagle falcon ferret finch fox gecko giraffe goose heron hedgehog horse ibis jaguar koala lemur leopard lion llama lynx magpie marmot moose mouse newt owl panda parrot pelican penguin pony puffin quail rabbit raven robin salmon seal sheep sparrow squirrel stork swan tiger toad tortoise toucan trout turtle walrus weasel whale wolf wombat yak zebra bear'.split(' '),
  'bakes builds carries catches chases collects counts crafts draws finds fixes folds gathers greets guards hides holds juggles keeps knits lifts loves mends misses opens packs paints plants pours pulls pushes reads rides sells sends sews shares sorts spins stacks steers sweeps swaps tosses trades wakes washes weighs wins wraps writes admires borrows brings cleans cooks delivers follows hunts invents measures polishes rescues tunes'.split(' '),
  'amber brave calm clever cosy crisp curious daring eager early fancy gentle giant golden happy honest humble jolly keen kind lively lucky merry mighty modest noble patient polite proud quick quiet rapid rosy royal rustic shiny silent silver simple sleepy smart snowy sunny swift tidy tiny upbeat velvet vivid warm wise witty young zesty bold bright cheerful dapper fresh frosty grand nimble playful steady'.split(' '),
  'apples anchors bells boats books boxes bricks buttons candles carrots clocks coins cookies drums feathers flags flowers gloves hats kites keys lamps lanterns leaves lemons letters maps marbles melons mittens moons needles nuts oars pebbles pencils pianos pillows plums puzzles ribbons rings rockets ropes scarves seeds shells shoes socks spoons stamps stars stones tables teacups tickets tools towels trumpets tulips umbrellas violins wagons whistles'.split(' '),
];
export function vaultNameFor(agent: string): string {
  const hex = agent.toLowerCase().replace(/^0x/, '');
  return [0, 1, 3, 4].map((list, i) => { const words = WORDS[list]!; return words[parseInt(hex.slice(i * 8, i * 8 + 8), 16) % words.length]; }).join(' ');
}

export const PASSKEY_NAME_WORDS = 6;

export function passkeyName(wallet: string, code: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) throw new RangeError('not a wallet address');
  const norm = normalizeCode(code);
  if (!norm) throw new RangeError('not an owner code');
  const h = keccak256(new TextEncoder().encode(`crow owner passkey name\n${wallet.toLowerCase()}\n${norm}`)).slice(2);
  return Array.from({ length: PASSKEY_NAME_WORDS }, (_, i) => { const words = WORDS[i % WORDS.length]!; return words[parseInt(h.slice(i * 8, i * 8 + 8), 16) % words.length]; }).join(' ');
}

export const MAX_LIFETIME_S = 24 * 3600;

export type RequestState = 'pending' | 'approved' | 'cancelled' | 'expired';

export interface PendingRequest {
  code: string;
  query: string;
  agent: Address;
  expiresAt: number;
  state: RequestState;
  approvedAt?: number;
  passkey?: string;
}

function randomBelow(n: number): number {
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  const buf = new Uint32Array(1);
  for (;;) {
    globalThis.crypto.getRandomValues(buf);
    if (buf[0]! < limit) return buf[0]! % n;
  }
}

export function makeCode(): string {
  return WORDS.map((list) => list[randomBelow(list.length)]).join('-');
}

export function normalizeCode(input: string): string | null {
  const parts = input.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  if (parts.length !== WORDS.length || parts.some((w, i) => !WORDS[i]!.includes(w))) return null;
  return parts.join('-');
}

export function showCode(code: string): string {
  return code.split('-').join(' ');
}

export function requestMessage(query: string, expiresAt: number): string {
  return `Crow request\n${query}\nexpires ${expiresAt}`;
}

export class LookupLimiter {
  private readonly misses = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit = 20, windowMs = 10 * 60_000) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  check(who: string, now = Date.now()): void {
    const all = (this.misses.get('*') ?? []).filter((t) => now - t < this.windowMs);
    this.misses.set('*', all);
    if (all.length >= this.limit * 25) throw new RangeError('Too many unknown codes are being tried right now. Wait a few minutes, then check the sentence your agent gave you.');
    const recent = (this.misses.get(who) ?? []).filter((t) => now - t < this.windowMs);
    this.misses.set(who, recent);
    if (recent.length >= this.limit) throw new RangeError('Too many unknown codes from here. Wait a few minutes, then check the sentence your agent gave you.');
  }

  miss(who: string, now = Date.now()): void {
    this.misses.set(who, [...(this.misses.get(who) ?? []), now]);
    this.misses.set('*', [...(this.misses.get('*') ?? []), now]);
    if (this.misses.size > 10_000) for (const [k, v] of this.misses) if (k !== '*' && !v.some((t) => now - t < this.windowMs)) this.misses.delete(k);
  }
}

export const visitorOf = (client: string): string => {
  const ip = client.trim().toLowerCase();
  if (!ip.includes(':')) return ip;
  const head = ip.split('::')[0]!.split(':');
  return `${head.slice(0, 4).join(':')}::/64`;
};

export class RateLimit {
  private readonly hits = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  take(who: string, now = Date.now()): void {
    const recent = (this.hits.get(who) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(who, recent);
      throw new RangeError('Too many requests from here. Nothing was approved, moved or charged. Wait a few minutes and try again.');
    }
    recent.push(now);
    this.hits.set(who, recent);
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k);
  }
}

export class RequestBook {
  private readonly byCode = new Map<string, PendingRequest>();
  private readonly now: () => number;
  private readonly save: (req: PendingRequest) => void;

  constructor(now: () => number = () => Math.floor(Date.now() / 1000), persist: { initial?: PendingRequest[]; save?: (req: PendingRequest) => void } = {}) {
    this.now = now;
    this.save = persist.save ?? (() => {});
    for (const r of persist.initial ?? []) this.byCode.set(r.code, r);
  }

  async open(input: { query: string; agent: Address; expiresAt: number; signature: Hex }): Promise<PendingRequest> {
    const t = this.now();
    if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= t) throw new RangeError('expiresAt must be a future time in unix seconds.');
    if (input.expiresAt > t + MAX_LIFETIME_S) throw new RangeError(`expiresAt may be at most ${MAX_LIFETIME_S / 3600} hours ahead.`);
    const ok = await verifyMessage({ address: input.agent, message: requestMessage(input.query, input.expiresAt), signature: input.signature }).catch(() => false);
    if (!ok) throw new RangeError('The signature does not match the agent address in the request.');
    this.sweep();
    let code = makeCode();
    while (this.byCode.has(code)) code = makeCode();
    const req: PendingRequest = { code, query: input.query, agent: input.agent, expiresAt: input.expiresAt, state: 'pending' };
    this.byCode.set(code, req);
    this.save(req);
    return req;
  }

  get(input: string): PendingRequest | null {
    const code = normalizeCode(input);
    if (!code) return null;
    const req = this.byCode.get(code);
    if (!req) return null;
    if (req.state === 'pending' && req.expiresAt <= this.now()) req.state = 'expired';
    return req;
  }

  usable(input: string): PendingRequest {
    const req = this.get(input);
    if (!req) throw new RangeError('This code is not known. Check it against your agent\'s message, or ask your agent for a new one.');
    if (req.state === 'expired') throw new RangeError('This code expired. Ask your agent for a new one.');
    if (req.state === 'cancelled') throw new RangeError('This request was cancelled. Ask your agent for a new one if you still want it.');
    if (req.state === 'approved') throw new RangeError('This request was already approved. Codes work once.');
    return req;
  }

  mark(input: string, state: 'approved' | 'cancelled', passkey?: string): void {
    const req = this.get(input);
    if (req && (req.state === 'pending' || (state === 'approved' && req.state === 'expired'))) {
      req.state = state;
      if (state === 'approved') req.approvedAt = this.now();
      if (state === 'approved' && passkey) req.passkey = passkey;
      this.save(req);
    }
  }

  reopen(input: string): void {
    const req = this.get(input);
    if (req?.state !== 'approved') return;
    req.state = 'pending';
    delete req.approvedAt;
    this.save(req);
  }

  private sweep(): void {
    const t = this.now();
    for (const [code, req] of this.byCode) if (Math.max(req.expiresAt, (req.approvedAt ?? 0) + 30 * 86_400) + 86_400 < t) this.byCode.delete(code);
  }
}
