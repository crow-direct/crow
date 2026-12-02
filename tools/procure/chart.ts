import { deflateSync, gunzipSync } from 'node:zlib';

export interface Series {
  names: string[];
  points: number[][];
}

export const COLORS: Array<[string, [number, number, number]]> = [['blue', [37, 99, 235]], ['orange', [234, 88, 12]], ['green', [22, 163, 74]], ['purple', [147, 51, 234]], ['red', [220, 38, 38]], ['teal', [13, 148, 136]]];

const GLYPHS: Record<string, string[]> = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
};

const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

export function encodePng(width: number, height: number, rgb: Uint8Array): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    Buffer.from(rgb.buffer, rgb.byteOffset + y * width * 3, width * 3).copy(raw, y * (width * 3 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const tick = (v: number) => {
  const a = Math.abs(v);
  return a >= 100 || Number.isInteger(v) ? String(Math.round(v)) : a >= 10 ? v.toFixed(1) : v.toFixed(2);
};

function niceStep(span: number, count: number): number {
  const raw = span / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
}

export function lineChart(s: Series, o: { width?: number; height?: number } = {}): Buffer {
  const W = o.width ?? 960, H = o.height ?? 420, L = 64, R = 16, T = 16, B = 40;
  const px = new Uint8Array(W * H * 3).fill(255);
  const set = (x: number, y: number, c: readonly number[]) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = (Math.round(y) * W + Math.round(x)) * 3;
    px[i] = c[0]!; px[i + 1] = c[1]!; px[i + 2] = c[2]!;
  };
  const line = (x0: number, y0: number, x1: number, y1: number, c: readonly number[], thick = 1) => {
    const n = Math.max(1, Math.ceil(Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))));
    for (let i = 0; i <= n; i++) {
      const x = x0 + ((x1 - x0) * i) / n, y = y0 + ((y1 - y0) * i) / n;
      for (let d = 0; d < thick; d++) set(x, y + d, c);
    }
  };
  const text = (str: string, x: number, y: number, c: readonly number[]) => {
    let cx = x;
    for (const ch of str) {
      const g = GLYPHS[ch];
      if (g) g.forEach((row, ry) => [...row].forEach((bit, rx) => { if (bit === '1') set(cx + rx, y + ry, c); }));
      cx += 6;
    }
  };
  const rows = s.points.filter((p) => p.length === s.names.length + 1 && p.every((v) => Number.isFinite(v)));
  const grey = [210, 214, 220], ink = [60, 64, 72];
  line(L, T, L, H - B, ink);
  line(L, H - B, W - R, H - B, ink);
  if (rows.length < 2) return encodePng(W, H, px);
  const xs = rows.map((p) => p[0]!), ys = rows.flatMap((p) => p.slice(1));
  const x0 = Math.min(...xs);
  let [x1, y0, y1] = [Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  if (x1 === x0) x1 = x0 + 1;
  if (y1 === y0) { y0 -= 1; y1 += 1; }
  const sx = (x: number) => L + ((x - x0) / (x1 - x0)) * (W - L - R);
  const sy = (y: number) => H - B - ((y - y0) / (y1 - y0)) * (H - T - B);
  const ystep = niceStep(y1 - y0, 6);
  const ystart = Math.ceil(y0 / ystep) * ystep;
  for (let i = 0, v = ystart; i < 20 && Number.isFinite(v) && v <= y1 + Math.abs(ystep) * 1e-6; i++, v = ystart + i * ystep) {
    line(L + 1, sy(v), W - R, sy(v), grey);
    const t = tick(v);
    text(t, L - 6 - t.length * 6, sy(v) - 3, ink);
  }
  const xstep = niceStep(x1 - x0, 8);
  const xstart = Math.ceil(x0 / xstep) * xstep;
  for (let i = 0, v = xstart; i < 20 && Number.isFinite(v) && v <= x1 + Math.abs(xstep) * 1e-6; i++, v = xstart + i * xstep) {
    line(sx(v), H - B, sx(v), H - B + 4, ink);
    const t = tick(v);
    text(t, sx(v) - (t.length * 6) / 2, H - B + 10, ink);
  }
  const every = Math.max(1, Math.floor(rows.length / (W - L - R)));
  for (let k = 0; k < Math.min(s.names.length, COLORS.length); k++) {
    const c = COLORS[k]![1];
    let prev: number[] | undefined;
    for (let i = 0; i < rows.length; i += every) {
      const p = rows[i]!;
      if (prev) line(sx(prev[0]!), sy(prev[k + 1]!), sx(p[0]!), sy(p[k + 1]!), c, 2);
      prev = p;
    }
  }
  return encodePng(W, H, px);
}

export interface ChartSpec {
  csv?: { pointer: string; encoding: 'text' | 'base64-gzip' };
  x: { pointer?: string; column?: string; scale?: number };
  series: Array<{ name: string; pointer?: string; column?: string; scale?: number }>;
}

export function csvColumns(text: string, wanted: string[], cap = 5000): Record<string, number[]> | string {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length < 3) return 'the CSV has fewer than two rows';
  const head = lines[0]!.split(',').map((h) => h.trim());
  const idx = wanted.map((w) => head.indexOf(w));
  const missing = wanted.filter((_, i) => idx[i]! < 0);
  if (missing.length) return `the CSV has no column ${missing[0]!.replace(/[^\x20-\x7e]/g, '?').slice(0, 40)}`;
  const step = Math.max(1, Math.floor((lines.length - 1) / cap));
  const out: Record<string, number[]> = Object.fromEntries(wanted.map((w) => [w, []]));
  for (let r = 1; r < lines.length; r += step) {
    const cells = lines[r]!.split(',');
    const nums = idx.map((i) => Number(cells[i!]));
    if (nums.some((n) => !Number.isFinite(n))) continue;
    wanted.forEach((w, k) => out[w]!.push(nums[k]!));
  }
  return out;
}

export function at(doc: unknown, pointer: string): unknown {
  if (pointer === '') return doc;
  if (!pointer.startsWith('/')) return undefined;
  let cur: unknown = doc;
  for (const raw of pointer.slice(1).split('/')) {
    const k = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(cur) && /^(0|[1-9][0-9]*)$/.test(k)) cur = cur[Number(k)];
    else if (cur && typeof cur === 'object' && Object.hasOwn(cur, k)) cur = (cur as Record<string, unknown>)[k];
    else return undefined;
  }
  return cur;
}

function seriesFromCsv(doc: unknown, spec: ChartSpec): Series | string {
  const raw = at(doc, spec.csv!.pointer);
  if (typeof raw !== 'string' || raw.length > 20_000_000) return `there is no CSV text at ${spec.csv!.pointer}`;
  let text: string;
  try {
    text = spec.csv!.encoding === 'base64-gzip' ? gunzipSync(Buffer.from(raw, 'base64'), { maxOutputLength: 200_000_000 }).toString('utf8') : raw;
  } catch {
    return `the CSV at ${spec.csv!.pointer} does not decode as ${spec.csv!.encoding}`;
  }
  const names = [spec.x.column ?? '', ...spec.series.slice(0, COLORS.length).map((s) => s.column ?? '')];
  if (names.some((n) => !n)) return 'a CSV chart names a column for x and for every series';
  const cols = csvColumns(text, names);
  if (typeof cols === 'string') return cols;
  const first = cols[names[0]!]![0] ?? 0;
  const xs = cols[names[0]!]!.map((v) => (v - first) * (spec.x.scale ?? 1));
  if (xs.length < 2) return 'the CSV has fewer than two usable rows';
  const series = spec.series.slice(0, COLORS.length);
  return { names: series.map((s) => s.name), points: xs.map((x, i) => [x, ...series.map((s, k) => cols[names[k + 1]!]![i]! * (s.scale ?? 1))]) };
}

export function seriesFrom(doc: unknown, spec: ChartSpec, cap = 200_000): Series | string {
  if (spec.csv) return seriesFromCsv(doc, spec);
  const nums = (v: unknown, scale = 1) => (Array.isArray(v) && v.length >= 2 && v.length <= cap && v.every((n) => typeof n === 'number' && Number.isFinite(n)) ? (v as number[]).map((n) => n * scale) : null);
  const xs = nums(at(doc, spec.x.pointer ?? ''), spec.x.scale);
  if (!xs) return `the x values at ${spec.x.pointer} are not a list of numbers`;
  const cols: number[][] = [];
  for (const sr of spec.series.slice(0, COLORS.length)) {
    const ys = nums(at(doc, sr.pointer ?? ''), sr.scale);
    if (!ys || ys.length !== xs.length) return `the series ${sr.name} at ${sr.pointer} is not a list of ${xs.length} numbers`;
    cols.push(ys);
  }
  return { names: spec.series.slice(0, COLORS.length).map((sr) => sr.name), points: xs.map((x, i) => [x, ...cols.map((c) => c[i]!)]) };
}
