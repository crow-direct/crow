type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface ShownHashes {
  deal: string;
  deliverable: string;
  acceptance: string;
  record: string | null;
  deliveryHash: string | null;
}

export interface ShownOrder {
  ordered: string;
  reasons: string[];
  opens: 'yes' | 'key-failed' | 'unknown';
}

export function jcsOf(v: J): string {
  if (Array.isArray(v)) return `[${v.map(jcsOf).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${jcsOf(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

export function keccakOf(text: string): string {
  const M = (1n << 64n) - 1n;
  const rotl = (x: bigint, n: bigint): bigint => (n === 0n ? x : ((x << n) | (x >> (64n - n))) & M);
  const RC: bigint[] = [];
  let lfsr = 1;
  for (let round = 0; round < 24; round++) {
    let c = 0n;
    for (let j = 0; j < 7; j++) {
      if (lfsr & 1) c |= 1n << BigInt((1 << j) - 1);
      lfsr = lfsr & 0x80 ? ((lfsr << 1) ^ 0x171) & 0xff : lfsr << 1;
    }
    RC.push(c);
  }
  const data = new TextEncoder().encode(text);
  const rate = 136;
  const padded = new Uint8Array((Math.floor(data.length / rate) + 1) * rate);
  padded.set(data);
  padded[data.length] = 1;
  padded[padded.length - 1]! |= 0x80;
  const a: bigint[] = new Array(25).fill(0n);
  for (let at = 0; at < padded.length; at += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let w = 0n;
      for (let b = 7; b >= 0; b--) w = (w << 8n) | BigInt(padded[at + i * 8 + b]!);
      a[i]! ^= w;
    }
    for (const rc of RC) {
      const c = [0, 1, 2, 3, 4].map((x) => a[x]! ^ a[x + 5]! ^ a[x + 10]! ^ a[x + 15]! ^ a[x + 20]!);
      for (let x = 0; x < 5; x++) {
        const d = c[(x + 4) % 5]! ^ rotl(c[(x + 1) % 5]!, 1n);
        for (let y = 0; y < 25; y += 5) a[x + y]! ^= d;
      }
      let [x, y, cur] = [1, 0, a[1]!];
      for (let t = 0; t < 24; t++) {
        [x, y] = [y, (2 * x + 3 * y) % 5];
        const next = a[x + 5 * y]!;
        a[x + 5 * y] = rotl(cur, BigInt((((t + 1) * (t + 2)) / 2) % 64));
        cur = next;
      }
      for (let row = 0; row < 25; row += 5) {
        const r = a.slice(row, row + 5);
        for (let i = 0; i < 5; i++) a[row + i] = r[i]! ^ (~r[(i + 1) % 5]! & M & r[(i + 2) % 5]!);
      }
      a[0]! ^= rc;
    }
  }
  let out = '0x';
  for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) out += Number((a[i]! >> BigInt(8 * b)) & 0xffn).toString(16).padStart(2, '0');
  return out;
}

export function plainWords(x: unknown, max: number): string {
  const t = String(x ?? '').normalize('NFKC').replace(/[\p{Cf}\p{Cc}\p{Co}\p{Cs}ᅟᅠ⠀ㅤﾠ]/gu, ' ').replace(/[<>"“”„‟«»‹›]/g, '').replace(/(\p{M}{2})\p{M}+/gu, '$1').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).trim()}…` : t;
}

export function shownOrder(given: J, want: ShownHashes): ShownOrder | null {
  const lc = (x: unknown): string => String(x ?? '').toLowerCase();
  if (!given || typeof given !== 'object') return null;
  if (keccakOf(jcsOf(given.deliverable)) !== lc(want.deliverable) || keccakOf(jcsOf(given.acceptance)) !== lc(want.acceptance)) return null;
  const ordered = plainWords(given.deliverable?.description, 240);
  const unknown: ShownOrder = { ordered, reasons: [], opens: 'unknown' };
  const r = given.record;
  if (!want.record || !r) return unknown;
  if (keccakOf(jcsOf(r)) !== lc(want.record) || lc(r.commitmentId) !== lc(want.deal) || lc(r.deliveryHash) !== lc(want.deliveryHash) || r.aggregate?.decision !== 'reject') return null;
  const words: Record<string, string> = {
    row_count_range: 'It has the wrong number of rows.',
    csv_columns_exact: 'It does not have the columns that were ordered.',
    unique_key: 'It has duplicate entries where each one had to be different.',
    hidden_characters_max: 'It contains hidden characters.',
    regex: 'Its text does not follow the pattern that was ordered.',
    json_schema: 'It is not in the format that was ordered.',
  };
  const said: string[] = Array.isArray(r.aggregate.reasons) ? r.aggregate.reasons.map(String) : [];
  if (said.includes('intake refused the delivery: buyer_key_mismatch')) return { ordered, reasons: ['The key that opens the file did not pass its check.'], opens: 'key-failed' };
  const checks: J[] = Array.isArray(given.acceptance?.deterministicChecks) ? given.acceptance.deterministicChecks : [];
  const reasons: string[] = [];
  for (const line of said) {
    const failed = /^required deterministic check failed: (.+)$/.exec(line);
    const judges = /^([0-9]+) of ([0-9]+) valid verdicts fail$/.exec(line);
    if (failed) {
      for (const id of failed[1]!.split(', ')) {
        const place = /^check-([0-9]+)$/.exec(id);
        const check = given.acceptance.salt === undefined ? checks.find((c) => c.id === id) : checks[Number(place?.[1] ?? 0) - 1];
        reasons.push(words[String(check?.type)] ?? 'It failed a check that the order required.');
      }
    } else if (judges) reasons.push(`${judges[1]} of ${judges[2]} judges found that it is not what was ordered.`);
  }
  return reasons.length ? { ordered, reasons: [...new Set(reasons)].slice(0, 5), opens: 'yes' } : unknown;
}
