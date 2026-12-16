// robot-run.mjs: packs one robot run as one signed JSON file, and shows a run or its terms. Uses only Node 22. Sends nothing.
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const [command, file] = process.argv.slice(2), KEY = 'recorder.key.pem';
// Everything printed goes through here: a file's text can hold characters that move the cursor or hide words.
const print = (lines) => console.log(lines.map((line) => String(line).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '?')).join('\n'));
const quote = (text) => text.split('\n').map((line) => `| ${line}`);
const json = (x) => JSON.stringify(x);
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const save = (name, value) => writeFileSync(name, `${json(value)}\n`);
const fingerprint = (key) => `sha256:${createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex')}`;

function example() {
  const points = [[0, 0], [10000, -45000], [30000, -20000], [0, 0]], telemetry = { t_ms: [], q1_mdeg: [], q2_mdeg: [] };
  for (let i = 0; i <= 600; i++) {
    const leg = Math.min(Math.floor(i / 200), 2), part = (i - leg * 200) / 200;
    const at = (joint) => Math.round(points[leg][joint] + (points[leg + 1][joint] - points[leg][joint]) * part);
    telemetry.t_ms.push(i * 10);
    telemetry.q1_mdeg.push(at(0));
    telemetry.q2_mdeg.push(at(1));
  }
  const rights = { licence: 'robot-run-licence-draft-1', permitted_use: 'research-only', exclusive: false, people: 'none-recorded' };
  const facts = { format: 'robot-run/1', run_id: 'run-0001', order_number: '00000000000000000000000000000001', robot_type: 'two-joint arm', source: 'simulated', controlled_by: 'program', task: 'Start at (0, 0), pass (10000, -45000), then (30000, -20000), and return.' };
  save('run.json', { ...facts, recorded_at: new Date().toISOString(), made_for_this_order: false, rights, telemetry });
  print(['Wrote run.json: a computed run, marked "simulated".']);
}

function signRun() {
  const run = read(file), run_text = json(run);
  if (!existsSync(KEY)) writeFileSync(KEY, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const key = readFileSync(KEY), publicKey = createPublicKey(key);
  save('delivery.json', { run, run_text, signature: sign('sha256', Buffer.from(run_text), key).toString('base64'), public_key: publicKey.export({ type: 'spki', format: 'pem' }) });
  print([`Wrote delivery.json, ${readFileSync('delivery.json').length} bytes (the limit is 1048576).`, `Your recorder key's fingerprint: ${fingerprint(publicKey)}`]);
}

// The upper part holds only what this tool works out. Every line that repeats the file's own words starts with "| ".
function show() {
  const { run, run_text, signature, public_key, files } = read(file);
  const attempt = (f) => { try { return f(); } catch { return undefined; } };
  const key = attempt(() => createPublicKey(public_key));
  const valid = attempt(() => key.asymmetricKeyDetails.namedCurve === 'prime256v1' && Buffer.from(signature, 'base64').toString('base64') === signature && verify('sha256', Buffer.from(run_text), key, Buffer.from(signature, 'base64'))) === true;
  const same = attempt(() => isDeepStrictEqual(JSON.parse(run_text), run)) === true;
  // The key to separate files opens them for anyone who has it. So it is taken out of the file's own words, wherever it
  // stands there, and never out of what this tool worked out: a file could name those words as its key.
  const secrets = [], find = (x) => { if (x !== null && typeof x === 'object') for (const [name, y] of Object.entries(x)) if (name === 'dataKey' && typeof y === 'string' && y) secrets.push(y); else find(y); };
  find({ run, files });
  const safe = (x) => typeof x === 'string' ? secrets.reduce((text, secret) => text.replaceAll(secret, '(not shown: it opens the files)'), x)
    : Array.isArray(x) ? x.map(safe) : x !== null && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([name, y]) => [safe(name), safe(y)])) : x;
  const { telemetry, ...facts } = Object(run), t = Object(telemetry).t_ms;
  const numbers = (v) => Array.isArray(v) && v.length > 1 && v.every(Number.isSafeInteger);
  const largest = (v) => v.reduce((most, x, i) => Math.max(most, i ? Math.abs(x - v[i - 1]) : 0), 0);
  const lowest = (v) => v.reduce((a, b) => Math.min(a, b)), highest = (v) => v.reduce((a, b) => Math.max(a, b));
  print([
    'What this tool worked out:',
    `Signature: ${valid ? `valid, by the key ${fingerprint(key)}` : 'NOT VALID'}`,
    `Signed text: ${same ? 'the same as the run' : 'DIFFERS FROM THE RUN'}`,
    ...(valid && same ? ['Compare the key with the one the seller gave you.'] : ['DO NOT RELY ON THIS FILE: nothing shows who made what it says.']),
    `Largest time gap: ${numbers(t) ? `${largest(t)} ms` : 'not known, t_ms is not a list of whole numbers'}`,
    '', 'What it measured in each series of the file:',
    ...Object.entries(Object(telemetry)).map(([name, v]) => `| ${safe(name)}: ${numbers(v) ? `${v.length} samples, first ${v[0]}, last ${v.at(-1)}, lowest ${lowest(v)}, highest ${highest(v)}, largest change between two samples ${largest(v)}` : 'not a list of whole numbers'}`),
    ...(Array.isArray(files?.files) ? ['', `Separate files: ${files.files.length} in the list. The signature does not cover the list, and this tool did not look at the files.`, ...files.files.map((f) => `| ${safe(String(f?.path))}, ${safe(String(f?.bytes))} bytes`)] : []),
    '', 'What the file says, in its own words:', ...quote(JSON.stringify(safe(facts), null, 2)),
  ]);
  if (!valid || !same) process.exitCode = 1;
}

// The published checks, with the offer's own values in them. What then still differs is a rule somebody changed.
const SIGNED = ['signature', 'lengths', 'time', 'start-end', 'route', 'hidden'], PRACTICE = ['hidden'], WITH_FILES = ['files', ...SIGNED];
const FACTS = ['run_id', 'order_number', 'robot_type', 'source', 'controlled_by', 'task'], RIGHTS = ['licence', 'permitted_use', 'exclusive', 'people'];
const DATE = '^(unknown|20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\\.[0-9]{1,3})?Z)$';
// File rules that no delivery can meet, or that send the judges where they will not go. The judges hold the same rules.
function impossible(check, paths) {
  const found = [], stores = Array.isArray(check.stores) ? check.stores : [], host = (store) => store.split('/')[2], labels = (store) => host(store).split('.');
  const fits = (store) => typeof store === 'string' && store.length <= 1024 && /^https:\/\/[a-z0-9.-]+\/([A-Za-z0-9._~-]+\/)*$/.test(store) && labels(store).length > 1
    && labels(store).every((l) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l)) && /^[a-z]/.test(labels(store).at(-1)) && !/(^|\.)(local(host|domain)?|internal|home\.arpa)$/.test(host(store)) && !store.split('/').some((part) => part === '.' || part === '..');
  for (const store of stores) if (!fits(store)) found.push(`no judge can fetch from the store ${json(store)}: it takes an https address of a named public host, with no port, that ends in /`);
  if (stores.length > 4 || new Set(stores).size !== stores.length) found.push('the files check takes 1 to 4 different stores');
  for (const [name, most] of [['maxBytes', 268435456], ['maxFiles', 1000]]) if (!(check[name] >= 1 && check[name] <= most)) found.push(`files.${name} is ${json(check[name])}; the judges take a number from 1 to ${most}`);
  if (check.maxFiles < paths.length) found.push(`files.maxFiles is ${check.maxFiles}, and ${paths.length} files are named, so no delivery can pass`);
  const lower = paths.map((path) => String(path).toLowerCase());
  for (const path of paths) if (typeof path !== 'string' || path.length > 255 || !path.split('/').every((part) => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part) && !part.endsWith('.'))) found.push(`${json(path)} cannot be a file's name, so no delivery can pass`);
  if (new Set(lower).size !== lower.length) found.push('two files have names that differ only by case, so no delivery can pass');
  if (lower.some((path) => lower.some((other) => other.startsWith(`${path}/`)))) found.push('a name is both a file and a folder, so no delivery can pass');
  return found;
}
function published(checks, warn, ids) {
  const check = (id) => Object(checks.find((c) => c?.id === id));
  const fields = (x) => Object(Object(x).properties), run = fields(fields(check('record').schema).run), telemetry = fields(run.telemetry);
  const names = Object.keys(telemetry), moving = names.filter((name) => name !== 't_ms');
  const whole = (at, name, x) => (Number.isSafeInteger(x?.[name]) || warn(`${at} has no whole number for ${name}`), x?.[name]);
  const fixed = (name) => (run[name]?.const === undefined && warn(`run.${name} is not fixed to one value`), { const: run[name]?.const });
  const object = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
  const series = (name) => ({ pointer: `/run/telemetry/${name}` });
  for (const name of names) if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) warn(`the series name ${json(name)} is not plain letters, digits and _`);
  for (const name of RIGHTS) if (Object(run.rights?.const)[name] === undefined) warn(`run.rights does not fix ${name}`);
  const key = check('signature').publicKey?.spkiSha256;
  // A route may leave a series out, and the short text says so. It may not read another place, or one series twice.
  const path = (id, first, choice) => {
    const given = (Array.isArray(check(id).series) ? check(id).series : []).slice(first.length).map((s) => s?.pointer);
    const known = given.length > 0 && new Set(given).size === given.length && given.every((p) => choice.some((name) => p === series(name).pointer));
    return { id, type: 'passes_through', required: true, series: [...first.map(series), ...(known ? given.map((pointer) => ({ pointer })) : choice.map(series))], waypoints: check(id).waypoints, tolerance: whole(id, 'tolerance', check(id)) };
  };
  const listed = fields(fields(check('record').schema).files).files, given = listed?.items?.properties?.path?.enum;
  const paths = Array.isArray(given) && given.length > 0 && new Set(given).size === given.length ? given : [];
  const list = { type: 'object', required: ['files'], properties: { files: { type: 'array', minItems: paths.length, maxItems: paths.length, items: { type: 'object', required: ['path'], properties: { path: { enum: paths } } } } } };
  if (ids.includes('files') && paths.length === 0) warn('files.files.items.path names no files, each once');
  const want = [
    { id: 'record', type: 'json_schema', required: true, schema: object({ run_text: { type: 'string' }, signature: { type: 'string' }, public_key: { type: 'string' }, ...(ids.includes('files') ? { files: list } : {}), run: object({
      format: { const: 'robot-run/1' }, ...Object.fromEntries(FACTS.map((name) => [name, fixed(name)])), recorded_at: { type: 'string', pattern: DATE }, made_for_this_order: fixed('made_for_this_order'), rights: fixed('rights'),
      telemetry: object(Object.fromEntries((names.includes('t_ms') ? names : ['t_ms', ...names]).map((name) => [name, { type: 'array', minItems: whole(`run.telemetry.${name}`, 'minItems', telemetry[name]), maxItems: whole(`run.telemetry.${name}`, 'maxItems', telemetry[name]), items: { type: 'integer', minimum: whole(`run.telemetry.${name}`, 'minimum', telemetry[name]?.items), maximum: whole(`run.telemetry.${name}`, 'maximum', telemetry[name]?.items) } }]))),
    }) }) },
  ];
  const others = {
    files: () => {
      const { stores } = check('files');
      if (!Array.isArray(stores) || stores.length === 0) warn('the files check names no store, so there is nowhere to fetch the files');
      impossible(check('files'), paths).forEach(warn);
      return { id: 'files', type: 'files_present', required: true, list: '/files', stores, maxBytes: whole('files', 'maxBytes', check('files')), maxFiles: whole('files', 'maxFiles', check('files')) };
    },
    signature: () => ({ id: 'signature', type: 'signature_valid', required: true, alg: 'ecdsa-p256-sha256', publicKey: { pointer: '/public_key', format: 'spki-pem', spkiSha256: key }, message: { pointer: '/run_text', encoding: 'utf8', jsonEquals: '/run' }, signature: { pointer: '/signature', encoding: 'base64', format: 'der' } }),
    lengths: () => ({ id: 'lengths', type: 'equal_lengths', required: true, series: names.map(series) }),
    time: () => ({ id: 'time', type: 'monotonic_column', required: true, series: series('t_ms'), minStep: whole('time', 'minStep', check('time')), maxStep: whole('time', 'maxStep', check('time')) }),
    'start-end': () => path('start-end', ['t_ms'], moving),
    route: () => path('route', [], moving),
    hidden: () => ({ id: 'hidden', type: 'hidden_characters_max', required: true, max: { total: 0 } }),
  };
  for (const id of ids) if (check(id).id) want.push(others[id]()); else warn(`there is no check "${id}"`);
  return want;
}
// What a changed rule lets a seller do. The first that fits the changed place is printed with it.
const MEANS = [
  [/^record\.schema\.properties\.files\.properties\.files/, 'files may be missing, or others may come in their place'],
  [/additionalProperties$/, 'the file may carry fields nobody agreed on'],
  [/jsonEquals$/, 'an unsigned run can stand beside a text the seller did sign'],
  [/^signature\./, 'the signature may not cover this run'],
  [/\.required$/, 'something agreed may be missing, or its check may be ignored'],
  [/\.series/, "the check may read other numbers than the run's own"],
];
// Lists whose order says nothing are sorted before they are compared.
const ordered = (x, at) => (Array.isArray(x) && /\.required$|^lengths\.series$/.test(at) ? x.map(json).sort() : x);
function differences(want, got, at) {
  [want, got] = [ordered(want, at), ordered(got, at)];
  const open = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
  if (open(want) && open(got)) return [...new Set([...Object.keys(want), ...Object.keys(got)])].flatMap((name) => differences(Object.hasOwn(want, name) ? want[name] : undefined, Object.hasOwn(got, name) ? got[name] : undefined, `${at}.${name}`));
  return isDeepStrictEqual(want, got) ? [] : [`${at.replace(/^record\.schema\.properties\./, '').replaceAll('.properties.', '.')} is ${got === undefined ? 'missing' : json(got)}; the template has ${want === undefined ? 'nothing there' : json(want)}. ${MEANS.find(([place]) => place.test(at))?.[1].replace(/^/, 'So ') ?? 'So this rule is not the published one'}.`];
}

// Every place where the checks differ from the template that has these check IDs.
function changes(checks, ids) {
  const found = [], warn = (text) => void found.push(text), used = new Set();
  for (const want of published(checks, warn, ids)) {
    const i = checks.findIndex((c) => c?.id === want.id);
    used.add(i);
    found.push(...(i < 0 ? [`there is no check "${want.id}"`] : differences(want, checks[i], want.id)));
  }
  checks.forEach((c, i) => used.has(i) || warn(`the check ${json(c?.id)} is not in the template: read it below`));
  return found;
}
// Values that let more through than the template's. A buyer may have asked for one, so this is no warning, but it is said.
function looser(checks) {
  const found = [], check = (id) => Object(checks.find((c) => c?.id === id));
  const more = (at, value, limit) => value > limit && found.push(`${at} is ${value}; the template has ${limit}`);
  const less = (at, value, limit) => value < limit && found.push(`${at} is ${value}; the template has ${limit}`);
  const telemetry = Object(check('record').schema?.properties?.run?.properties?.telemetry?.properties), points = check('start-end').waypoints;
  for (const [name, x] of Object.entries(telemetry)) {
    less(`${name}.minItems`, x?.minItems, 500);
    less(`${name}.minimum`, x?.items?.minimum, name === 't_ms' ? 0 : -180000);
    if (name !== 't_ms') more(`${name}.maximum`, x?.items?.maximum, 180000);
  }
  for (const id of ['start-end', 'route']) more(`${id}.tolerance`, check(id).tolerance, 500);
  more('time.maxStep', check('time').maxStep, 50);
  less('time.minStep', check('time').minStep, 5);
  if (Array.isArray(points)) {
    const end = points.at(-1)?.[0], latest = telemetry.t_ms?.items?.maximum;
    if (points[0]?.[0] > 0) found.push(`start-end begins at ${points[0][0]} ms, so nothing checks where the run is before that`);
    if (points.length < 2) found.push('start-end has one point, so nothing checks where the run ends');
    else if (latest > end + 500) found.push(`t_ms.maximum is ${latest}; the template allows 500 after the end, here ${end + 500}`);
  }
  return found;
}

function terms() {
  const { price, fees, timeline, seller, sellerPayoutAddress, adjudicators, deliverable, checks, rubric, remedy } = read(file);
  const practice = checks.length === 2 && changes(checks, PRACTICE).length === 0, files = checks.some((c) => c?.id === 'files'), warnings = practice ? [] : changes(checks, files ? WITH_FILES : SIGNED);
  const warn = (text) => void warnings.push(text);
  if (rubric?.criteria?.length) warn(`the file is also scored by judges, on ${rubric.criteria.length} lines this tool does not print`);
  if (remedy && remedy.onReject !== 'full_refund') warn(`a failed check does not refund the full price: it says ${json(remedy.onReject)}`);
  const matches = warnings.length ? 'Template: the rules match no published template.' : practice ? "Template: the rules are those of the published practice.json, made for a first deal with Crow's test buyer." : `Template: the rules are those of the published ${files ? 'with-files.json' : 'signed.json'}.`;
  if (practice) warn('practice.json has no check of who signed the run, of equal lengths, of time order, of the start and end or of the route. A signed run needs signed.json');
  const signature = checks.find((c) => c?.id === 'signature');
  if (signature && !/^sha256:[0-9a-f]{64}$/.test(signature.publicKey?.spkiSha256)) warn("signature names no key: put the seller's fingerprint in");

  const tokens = (units) => (/^\d+$/.test(units) ? `${BigInt(units) / 1000000n}.${String(BigInt(units) % 1000000n).padStart(6, '0').replace(/0{1,4}$/, '')} tUSDC` : `NOT AN AMOUNT: ${json(units)}`);
  const range = (low, high) => `${low ?? 'no lowest'} to ${high ?? 'no highest'}`, last = (pointer) => String(pointer).replace('/run/telemetry/', '');
  const facts = (at, x) => {
    if (x?.const !== undefined) return [`${at} is ${json(x.const)}`];
    if (x?.items) return [`${at}: ${range(x.minItems, x.maxItems)} values, each ${range(x.items.minimum, x.items.maximum)}`];
    if (!x?.properties) return [`${at}: ${x?.pattern ? `text of the form ${x.pattern}` : `any ${x?.type ?? 'value'}`}`];
    return Object.entries(x.properties).flatMap(([name, y]) => facts(at ? `${at}.${name}` : name, y).map((line) => (x.required?.includes(name) ? line : `${line} (but ${name} MAY BE MISSING)`)));
  };
  const points = (c) => [`${c.series.map((s) => last(s.pointer)).join(', ')}: in order ${c.waypoints.map((p) => `(${p.join(', ')})`).join(', ')}, each value within ${c.tolerance}`];
  const words = {
    json_schema: (c) => facts('', c.schema),
    signature_valid: (c) => [`the key ${c.publicKey.spkiSha256} signed the text at ${c.message.pointer}, ${c.message.jsonEquals ? `which must equal ${c.message.jsonEquals}` : 'WHICH NOTHING TIES TO THE RUN'}`],
    equal_lengths: (c) => [`as many values in each of ${c.series.map((s) => last(s.pointer)).join(', ')}`],
    monotonic_column: (c) => [`steps in ${last(c.series.pointer)}: ${range(c.minStep ?? 0, c.maxStep)}`],
    passes_through: points,
    files_present: (c) => {
      const named = checks.find((x) => x?.id === 'record')?.schema?.properties?.files?.properties?.files?.items?.properties?.path?.enum;
      return [`${Array.isArray(named) ? `${named.length} files named ${named.join(', ')}` : 'files, WITH NO NAMES FIXED'}, at most ${c.maxFiles} files and ${c.maxBytes} bytes in all, fetched from ${c.stores.join(' or ')}. No check opens them`];
    },
    hidden_characters_max: (c) => [`invisible characters at most ${json(c.max)}`],
  };
  const short = (c) => { try { return words[c.type](c); } catch { return ['not a check this tool can put in words: read it below']; } };
  const found = [...new Set(warnings)], loose = looser(checks), some = (n, one) => (n ? [`${n} ${one}${n === 1 ? '' : 'S'}`] : []);
  const counted = [...some(found.length, 'WARNING'), ...some(loose.length, 'LOOSER VALUE')];
  if (counted.length) process.exitCode = 1;
  print([
...(counted.length ? [`${counted.join(' and ')}, listed below.`] : []), matches, '',
    `Price: ${tokens(price?.amount ?? price)}${fees ? `. You pay in all: ${tokens(fees.total.amount)}` : ', plus the judge\'s fee'}`,
    ...(seller ? [`Seller: ${seller}. Paid to: ${sellerPayoutAddress}`, `Judges: ${Object.entries(adjudicators ?? {}).map(([role, address]) => `${role} ${address}`).join(', ')}`] : []),
    ...Object.entries(timeline ?? {}).map(([name, t]) => `${name}: ${t.at} (${t.fromNow})`),
    '', "The seller's description. It is part of the contract both sides sign, and no check enforces it:", ...quote(String(deliverable.description)),
    '', 'The checks, in short:', ...checks.flatMap((c) => short(c).map((line) => `${c?.id}${c?.required === true ? '' : ' (NOT REQUIRED)'}: ${line}`)),
    '', 'Warnings:', ...(counted.length ? [...found.map((line) => `WARNING: ${line}`), ...loose.map((line) => `LOOSER: ${line}`)] : ['None.']),
    'Read the numbers and facts above yourself: no warning says that a point, a name, a price or a right is not the one you want.',
    ...(/"order_number":\{"const":"0{31}1"/.test(json(checks)) ? ['NOTE: this is the order number of the public example, not one a buyer made.'] : []),
    '', 'The checks, in full, which is what counts:', ...checks.map(json),
  ]);
}

const commands = { example, sign: file && signRun, show: file && show, terms: file && terms };
if (!Object.hasOwn(commands, command) || !commands[command]) {
  console.error('usage: node robot-run.mjs example | sign <run.json> | show <delivery.json> | terms <template or offer.json>');
  process.exitCode = 2;
} else {
  try {
    commands[command]();
  } catch (e) {
    print([`Stopped: ${file ?? command} cannot be read as this command needs it. ${command === 'show' ? 'Signature: NOT VALID. ' : ''}${e?.code ?? e?.name ?? ''}`]);
    process.exitCode = 1;
  }
}
