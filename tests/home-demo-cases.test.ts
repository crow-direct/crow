import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runChecks } from '../packages/judgment/src/checks/index.ts';
import { UntrustedData, type JudgmentCheck } from '../packages/judgment/src/index.ts';

const page = readFileSync(new URL('../site/home-client.js', import.meta.url), 'utf8');
const MAX_JUDGED_BYTES = 1_048_576;

const signer = generateKeyPairSync('ed25519');
const spki = signer.publicKey.export({ type: 'spki', format: 'der' });
const signed = (data: unknown) => {
  const message = JSON.stringify(data);
  return { data, message, key: spki.toString('base64'), signature: sign(null, Buffer.from(message), signer.privateKey).toString('base64') };
};
const signature = {
  type: 'signature_valid',
  alg: 'ed25519',
  publicKey: { pointer: '/key', format: 'spki-base64', spkiSha256: `sha256:${createHash('sha256').update(spki).digest('hex')}` },
  message: { pointer: '/message', encoding: 'utf8', jsonEquals: '/data' },
  signature: { pointer: '/signature', encoding: 'base64', format: 'raw' },
};
const schema = (data: unknown) => ({ type: 'json_schema', schema: { type: 'object', required: ['data'], properties: { data } } });
const list = (n: number, properties: Record<string, unknown>) => ({ type: 'array', minItems: n, maxItems: n, uniqueItems: true, items: { type: 'object', required: Object.keys(properties), properties } });
const integers = (minimum: number, maximum: number) => ({ type: 'array', minItems: 1, items: { type: 'integer', minimum, maximum } });

const parts = (off = 12) => Array.from({ length: 2000 }, (_, i) => ({ part: i + 1, offsetUm: i === 1500 ? off : (i % 90) - 45 }));
const STOPS = [[520, 130], [516, 70], [510, 69], [481, 116]];
const trip = (deciCelsius = 46) => {
  const at = Array.from({ length: 5 }, () => STOPS.flatMap((stop, i) => Array.from({ length: 40 }, (_, k) => stop.map((v, axis) => Math.round(v + ((STOPS[i + 1] ?? stop)[axis]! - v) * (k / 40)))))).flat();
  return { minute: at.map((_, i) => i * 5), lat: at.map((p) => p[0]), lon: at.map((p) => p[1]), deciCelsius: at.map((_, i) => (i === 300 ? deciCelsius : 40 + (i % 9))) };
};
const plate = (proteins = 96) => ({ wells: Array.from({ length: 384 }, (_, i) => ({ protein: Math.min(proteins, Math.floor(i / 4) + 1), repeat: (i % 2) + 1, dose: (Math.floor(i / 2) % 2) + 1, kdNm: 5 + ((i * 37) % 900) })), controls: [98, 101, 99, 103] });
const BLADES = Array.from({ length: 72 }, (_, i) => [1000 * Math.floor(i / 3), 120 * (i % 3), 900]);
const WAYPOINTS = BLADES.flatMap(([x, y, z]) => [[x! - 40, y!, z!], [x! + 4, y! - 3, z! + 5], [x! + 40, y!, z!]]);
const flight = (keep = 72) => {
  const at = BLADES.slice(0, keep).flatMap(([x, y, z]) => [[x! - 40, y!, z!], [x! + 4, y! - 3, z! + 5], [x! + 40, y!, z!]]);
  return { second: at.map((_, i) => i * 20), x: at.map((p) => p[0]), y: at.map((p) => p[1]), z: at.map((p) => p[2]), findings: BLADES.slice(0, keep).map((_, i) => ({ blade: i + 1, severity: i % 4 })) };
};

const passes = (axes: string[], waypoints: number[][], tolerance: number) => ({ type: 'passes_through', series: axes.map((a) => ({ pointer: `/data/${a}` })), waypoints, tolerance });
const CASES = [
  {
    market: '2,000 cast gearbox housings',
    checks: {
      '2,000 of 2,000': schema(list(2000, { part: { type: 'integer', minimum: 1, maximum: 2000 } })),
      'Within 0.05 mm': schema({ type: 'array', items: { type: 'object', required: ['offsetUm'], properties: { offsetUm: { type: 'integer', minimum: -50, maximum: 50 } } } }),
      'Inspector’s signature': signature,
    },
    good: signed(parts()),
    bad: signed(parts(51)),
    fails: ['Within 0.05 mm'],
  },
  {
    market: 'Cold-chain freight, eight lanes',
    checks: {
      'Stops reached': passes(['lat', 'lon'], Array.from({ length: 5 }, () => STOPS).flat(), 2),
      'Lane 6, under 8 °C': schema({ type: 'object', required: ['deciCelsius'], properties: { deciCelsius: integers(20, 80) } }),
      'Readings': { type: 'monotonic_column', series: { pointer: '/data/minute' }, minStep: 1, maxStep: 5 },
      'Dock signatures': signature,
    },
    good: signed(trip()),
    bad: signed(trip(94)),
    fails: ['Lane 6, under 8 °C'],
  },
  {
    market: 'Binding assay, 96 proteins',
    checks: {
      '96 of 96': schema({ type: 'object', required: ['wells'], properties: { wells: { type: 'array', items: { type: 'object', required: ['protein'], properties: { protein: { type: 'integer', minimum: 1, maximum: 96 } } } } } }),
      '384 wells': schema({ type: 'object', required: ['wells'], properties: { wells: list(384, { protein: { type: 'integer' }, repeat: { enum: [1, 2] }, dose: { enum: [1, 2] } }) } }),
      'In range': schema({ type: 'object', required: ['controls'], properties: { controls: integers(90, 110) } }),
    },
    good: signed(plate()),
    bad: signed({ ...plate(), controls: [98, 140] }),
    fails: ['In range'],
  },
  {
    market: 'Robot inspection, 24 turbines',
    checks: {
      '72 blades': schema({ type: 'object', required: ['findings'], properties: { findings: list(72, { blade: { type: 'integer', minimum: 1, maximum: 72 } }) } }),
      '216 of 216': passes(['x', 'y', 'z'], WAYPOINTS, 10),
      'Robot’s signature': signature,
    },
    good: signed(flight()),
    bad: signed(flight(69)),
    fails: ['72 blades', '216 of 216'],
  },
];

describe('the home page demo shows only checks the engine runs (T-729)', () => {
  it.each(CASES)('$market', ({ market, checks, good, bad, fails }) => {
    const labels = Object.keys(checks);
    for (const text of [market, ...labels]) expect(page, text).toContain(text);
    const list = Object.values(checks).map((c, i) => ({ id: `c${i}`, required: true, ...c })) as unknown as JudgmentCheck[];
    const failed = (delivery: unknown) => {
      const text = JSON.stringify(delivery);
      expect(Buffer.byteLength(text)).toBeLessThan(MAX_JUDGED_BYTES);
      const run = runChecks(list, { data: UntrustedData.wrap(text), mime: 'application/json' });
      expect(run.inconclusive).toEqual([]);
      return run.outcomes.flatMap((o, i) => (o.passed ? [] : [labels[i]]));
    };
    expect(failed(good)).toEqual([]);
    expect(failed(bad)).toEqual(fails);
    const sig = labels.find((l) => /signature/.test(l));
    if (sig) expect(failed({ ...good, data: bad.data })).toContain(sig);
  });
});
