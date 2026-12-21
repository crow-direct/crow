import { isDeepStrictEqual } from 'node:util';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { preflightDelivery } from './crow.mjs';

export const price = { token: 'tUSD', amount: '5000000' };
export const fee = { token: 'tUSD', amount: '1000000' };
const sha = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const object = (properties) => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
const series = (minimum, maximum) => ({
  type: 'array',
  minItems: 180,
  maxItems: 6000,
  items: { type: 'integer', minimum, maximum },
});
const time = { pointer: '/run/telemetry/t_ms' };
const angle = { pointer: '/run/telemetry/q1_mdeg' };
const checkpoints = [
  [0, 0],
  [625, 2026],
  [1250, 2865],
  [1875, 2026],
  [2500, 0],
  [3125, -2026],
  [3750, -2865],
  [4375, -2026],
  [5300, 0],
];

function makeTemplate(mode, order, fingerprint) {
  const sources = {
    kit: 'New MAKIINA Actuator Console simulation over virtual CAN',
    replay: 'Replay of an existing MAKIINA simulator capture',
    csv: 'Existing CSV declared by the operator to be simulated',
  };
  if (!Object.hasOwn(sources, mode)) throw Error('Unknown recording source');
  const facts = {
    format: 'robot-run/1',
    order_number: order,
    run_id: 'm-' + order,
    robot_type: 'MAKIINA M actuator',
    source: 'simulated',
    capture: mode,
    controlled_by: 'program',
    made_for_this_order: mode === 'kit',
    task: 'One 0.2 Hz output cycle, amplitude 0.05 rad, then hold at origin.',
    rights: { licence: 'local-demo-only', permitted_use: 'evaluation', exclusive: false, people: 'none-recorded' },
  };
  const expected = Object.fromEntries(Object.entries(facts).map(([k, v]) => [k, { const: v }]));
  const schema = object({
    run: object({
      ...expected,
      recorded_at: { type: 'string' },
      telemetry: object({ t_ms: series(0, 5600), q1_mdeg: series(-3300, 3300) }),
    }),
    run_text: { type: 'string' },
    public_key: { type: 'string' },
    signature: { type: 'string' },
  });
  const checks = [
    { id: 'record', type: 'json_schema', schema },
    {
      id: 'signature',
      type: 'signature_valid',
      alg: 'ecdsa-p256-sha256',
      publicKey: { pointer: '/public_key', format: 'spki-pem', spkiSha256: fingerprint },
      message: { pointer: '/run_text', encoding: 'utf8', jsonEquals: '/run' },
      signature: { pointer: '/signature', encoding: 'base64', format: 'der' },
    },
    { id: 'lengths', type: 'equal_lengths', series: [time, angle] },
    { id: 'clock', type: 'monotonic_column', series: time, minStep: 1, maxStep: 150 },
    { id: 'route', type: 'passes_through', series: [time, angle], waypoints: checkpoints, tolerance: 300 },
    { id: 'hidden', type: 'hidden_characters_max', max: { total: 0 } },
  ].map((c) => ({ ...c, required: true }));
  const deliverable = {
    kind: 'dataset',
    format: 'application/json',
    description: [
      sources[mode] + '. Order ' + order + '. ' + facts.task,
      'Signed relative output angles in millidegrees and elapsed milliseconds from the first reading.',
      '180 to 6000 pairs, gaps of 1 to 150 ms, absolute offset at most 3300 mdeg.',
      'Nine ordered waypoints within 300 ms and 300 mdeg per axis. The final window is 5.0 to 5.6 s.',
      'Local evaluation only. Checks do not prove physical motion, provenance, or continuity between samples.',
    ].join(' '),
  };
  const template = { deliverable, checks, fee, rubric: { criteria: [], passThreshold: 0 } };
  return { facts, template };
}

export function newOrder(mode) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const fingerprint = sha(publicKey.export({ type: 'spki', format: 'der' }));
  const order = randomBytes(16).toString('hex');
  const { facts, template } = makeTemplate(mode, order, fingerprint);
  function seal(telemetry, recordedAt = 'unknown') {
    const run = { ...facts, recorded_at: recordedAt, telemetry };
    const run_text = JSON.stringify(run);
    const signature = sign('sha256', Buffer.from(run_text), privateKey).toString('base64');
    const public_key = publicKey.export({ type: 'spki', format: 'pem' });
    const data = Buffer.from(JSON.stringify({ run, run_text, signature, public_key }) + '\n');
    if (data.length > 1048576) throw Error('Delivery exceeds Crow’s 1 MiB limit');
    return data;
  }
  return { order, fingerprint, template, seal };
}

export function inspect(terms, plaintext) {
  const { acceptance, deliverable } = terms;
  const format = deliverable.format;
  const checks = acceptance.deterministicChecks;
  const facts = checks.find((c) => c.id === 'record')?.schema?.properties?.run?.properties;
  const order = facts?.order_number?.const;
  const key = checks.find((c) => c.id === 'signature')?.publicKey?.spkiSha256;
  if (!/^[a-f0-9]{32}$/.test(order) || !/^sha256:[a-f0-9]{64}$/.test(key)) throw Error('Invalid recorder or order');
  const { template } = makeTemplate(facts.capture?.const, order, key);
  if (
    !isDeepStrictEqual(checks, template.checks) ||
    !isDeepStrictEqual(deliverable, template.deliverable) ||
    !isDeepStrictEqual(acceptance.rubric, template.rubric)
  ) {
    throw Error('Expected the trusted actuator terms');
  }
  return preflightDelivery({ plaintext, mime: format, format, acceptance });
}
