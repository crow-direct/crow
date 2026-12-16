// robot-run.mjs: packs one robot run as one signed JSON file. Uses only Node 22. Sends nothing.
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
const [command, file] = process.argv.slice(2), KEY = 'recorder.key.pem';
const fingerprint = (key) => `sha256:${createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex')}`;
const save = (name, value) => writeFileSync(name, `${JSON.stringify(value)}\n`);
if (command === 'example') {
  const points = [[0, 0], [10000, -45000], [30000, -20000], [0, 0]], telemetry = { t_ms: [], q1_mdeg: [], q2_mdeg: [] };
  for (let i = 0; i <= 600; i++) {
    const leg = Math.min(Math.floor(i / 200), 2), part = (i - leg * 200) / 200, at = (joint) => Math.round(points[leg][joint] + (points[leg + 1][joint] - points[leg][joint]) * part);
    telemetry.t_ms.push(i * 10); telemetry.q1_mdeg.push(at(0)); telemetry.q2_mdeg.push(at(1));
  }
  save('run.json', { format: 'robot-run/1', run_id: 'run-0001', order_number: '00000000000000000000000000000001', robot_type: 'two-joint arm', source: 'simulated', controlled_by: 'program', task: 'Start at (0, 0), pass (10000, -45000), then (30000, -20000), and return.', recorded_at: new Date().toISOString(), made_for_this_order: false, rights: { licence: 'robot-run-licence-draft-1', permitted_use: 'research-only', exclusive: false, people: 'none-recorded' }, telemetry });
  console.log('Wrote run.json: a computed run, marked "simulated".');
} else if (command === 'sign' && file) {
  if (!existsSync(KEY)) writeFileSync(KEY, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const key = readFileSync(KEY), publicKey = createPublicKey(key), run = JSON.parse(readFileSync(file, 'utf8')), run_text = JSON.stringify(run);
  save('delivery.json', { run, run_text, signature: sign('sha256', Buffer.from(run_text), key).toString('base64'), public_key: publicKey.export({ type: 'spki', format: 'pem' }) });
  console.log(`Wrote delivery.json, ${readFileSync('delivery.json').length} bytes (the limit is 1048576).\nYour recorder key's fingerprint: ${fingerprint(publicKey)}`);
} else if (command === 'show' && file) {
  const { run, run_text, signature, public_key } = JSON.parse(readFileSync(file, 'utf8')), key = createPublicKey(public_key), { telemetry, ...facts } = run, t = telemetry.t_ms;
  const series = Object.fromEntries(Object.entries(telemetry).map(([name, v]) => [name, { samples: v.length, first: v[0], last: v.at(-1), min: v.reduce((a, b) => Math.min(a, b)), max: v.reduce((a, b) => Math.max(a, b)) }]));
  console.log(JSON.stringify({ signatureValid: verify('sha256', Buffer.from(run_text), key, Buffer.from(signature, 'base64')), signedTextIsTheRun: isDeepStrictEqual(JSON.parse(run_text), run), fingerprint: fingerprint(key), ...facts, largestGapMs: t.slice(1).reduce((gap, x, i) => Math.max(gap, x - t[i]), 0), series }, null, 2));
} else if (command === 'terms' && file) {
  const { price, fees, timeline, seller, sellerPayoutAddress, adjudicators, deliverable, checks } = JSON.parse(readFileSync(file, 'utf8')), tokens = (units) => `${Number(units) / 1e6} tUSDC`, range = (low, high) => `${low ?? 'no lowest'} to ${high ?? 'no highest'}`;
  const facts = (at, x) => x.const !== undefined ? [`${at} is ${JSON.stringify(x.const)}`] : x.items ? [`${at}: ${range(x.minItems, x.maxItems)} values, each ${range(x.items.minimum, x.items.maximum)}`] : !x.properties ? [`${at}: ${x.pattern ? `text of the form ${x.pattern}` : `any ${x.type ?? 'value'}`}`] : Object.entries(x.properties).flatMap(([name, y]) => facts(at ? `${at}.${name}` : name, y).map((line) => ((x.required ?? []).includes(name) ? line : `${line} (but ${name} MAY BE MISSING)`)));
  const words = { json_schema: (c) => facts('', c.schema), signature_valid: (c) => [`signed by the key ${c.publicKey.spkiSha256}`], equal_lengths: (c) => [`as many values in each of ${c.series.map((s) => s.pointer).join(', ')}`], monotonic_column: (c) => [`steps in ${c.series.pointer}: ${range(c.minStep ?? 0, c.maxStep)}`], passes_through: (c) => [`passes in order ${c.waypoints.map((p) => `(${p.join(', ')})`).join(', ')}, each value within ${c.tolerance}`], hidden_characters_max: (c) => [`invisible characters at most ${JSON.stringify(c.max)}`] };
  const lines = [`Price: ${tokens(price.amount ?? price)}${fees ? `. You pay in all: ${tokens(fees.total.amount)}` : ', plus the judge\'s fee'}`, ...(seller ? [`Seller: ${seller}. Paid to: ${sellerPayoutAddress}`, `Judges: ${Object.entries(adjudicators ?? {}).map(([role, address]) => `${role} ${address}`).join(', ')}`] : []), ...Object.entries(timeline ?? {}).map(([name, t]) => `${name}: ${t.at} (${t.fromNow})`)];
  lines.push('', "The seller's description:", ...deliverable.description.split('\n').map((line) => `| ${line}`), '', 'The checks, in short:', ...checks.flatMap((c) => (words[c.type]?.(c) ?? ['see below']).map((line) => `${c.id}${c.required ? '' : ' (NOT REQUIRED)'}: ${line}`)), '', 'The checks, in full, which is what counts:', ...checks.map((c) => JSON.stringify(c)));
  if (/order_number":\{"const":"0{31}1"/.test(JSON.stringify(checks))) lines.push('', 'NOTE: this is the order number of the public example, not one a buyer made.');
  console.log(lines.join('\n').replace(/(?!\n)\p{C}/gu, '?'));
} else {
  console.error('usage: node robot-run.mjs example | sign <run.json> | show <delivery.json> | terms <template or offer.json>');
  process.exitCode = 2;
}
