import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign as signWith } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHECK_TYPES, MAX_PRICE_UNITS } from '../apps/test-agents/src/buyer-rules.ts';
import { readWorkTemplate, type WorkTemplate } from '../examples/setup-work-api.ts';
import { filesWindowSec, runChecks, UntrustedData, validateCheck, validateTerms, type JudgmentCheck } from '../packages/judgment/src/index.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const root = new URL('..', import.meta.url).pathname;
const FILES = ['robot-run.mjs', 'practice.json', 'signed.json'] as const;
const source = (name: string) => readFileSync(join(root, 'fixtures/terms/robot-run', name), 'utf8');
const page = readFileSync(join(root, 'site/robot-terms.txt'), 'utf8');

let dir: string, fingerprint: string, run: J, practice: WorkTemplate, signed: WorkTemplate;
const tool = (...args: string[]) => spawnSync(process.execPath, ['robot-run.mjs', ...args], { cwd: dir, encoding: 'utf8' });
const sign = (value: J): J => {
  writeFileSync(join(dir, 'changed.json'), JSON.stringify(value));
  const r = tool('sign', 'changed.json');
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(readFileSync(join(dir, 'delivery.json'), 'utf8'));
};
const changed = (f: (r: J) => void): J => {
  const copy = structuredClone(run);
  f(copy);
  return copy;
};
const failed = (t: WorkTemplate, delivery: J) =>
  runChecks(t.checks as JudgmentCheck[], { data: UntrustedData.wrap(JSON.stringify(delivery)), mime: 'application/json' }).outcomes.filter((o) => !o.passed).map((o) => o.checkId);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'robot-run-'));
  writeFileSync(join(dir, 'robot-terms.txt'), page);
  const extract = /```sh\n([\s\S]*?)\n```/.exec(page)![1]!.split('\n').slice(1).join('\n');
  const got = spawnSync('sh', ['-c', extract], { cwd: dir, encoding: 'utf8' });
  expect(got.status, got.stderr).toBe(0);
  expect(tool('example').status).toBe(0);
  run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  fingerprint = /sha256:[0-9a-f]{64}/.exec(tool('sign', 'run.json').stdout)![0];
  practice = readWorkTemplate(join(dir, 'practice.json'));
  writeFileSync(join(dir, 'mine.json'), readFileSync(join(dir, 'signed.json'), 'utf8').replace('sha256:PUT-YOUR-FINGERPRINT-HERE', fingerprint));
  signed = readWorkTemplate(join(dir, 'mine.json'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('the robot run terms (site/robot-terms.txt, crow#1312)', () => {
  it("the page's own commands write the three files of fixtures/terms/robot-run", () => {
    for (const name of FILES) expect(readFileSync(join(dir, name), 'utf8').trimEnd(), name).toBe(source(name).trimEnd());
  });

  it('every check is one the library accepts, and the two templates state the same contract', () => {
    for (const t of [practice, signed]) {
      for (const c of t.checks as JudgmentCheck[]) expect([c.id, c.required, validateCheck(c)]).toEqual([c.id, true, undefined]);
      expect(validateTerms({ deterministicChecks: t.checks, rubric: { passThreshold: 0, criteria: [] } } as J, t.deliverable.description)).toEqual([]);
    }
    const contract = (x: WorkTemplate) => x.deliverable.description.split('\n').filter((l) => !/^(What the checks hold|Not checked):/.test(l));
    expect(contract(signed)).toEqual(contract(practice));
    expect(contract(signed)).toHaveLength(signed.deliverable.description.split('\n').length - 2);
  });

  it("practice.json uses only what Crow's test buyer takes, and signed.json does not", () => {
    const types = (t: WorkTemplate) => t.checks.map((c) => c.type).filter((x) => !(CHECK_TYPES as readonly string[]).includes(x));
    expect(types(practice)).toEqual([]);
    expect(types(signed)).toEqual(['signature_valid', 'equal_lengths', 'monotonic_column', 'passes_through', 'passes_through']);
    expect(BigInt(practice.price)).toBeLessThanOrEqual(BigInt(MAX_PRICE_UNITS));
  });

  it('marks the licence as a draft no lawyer has reviewed, in the terms and on the page', () => {
    expect(practice.deliverable.description).toContain(`DRAFT LICENCE ${run.rights.licence}, not reviewed by a lawyer.`);
    expect(page).toContain('No lawyer has reviewed it');
  });

  it('passes the example run under both templates', () => {
    const delivery = sign(run);
    expect(failed(practice, delivery)).toEqual([]);
    expect(failed(signed, delivery)).toEqual([]);
  });

  const t = (r: J) => r.telemetry;
  const cases: [string, string, () => J][] = [
    ['record', 'a run marked real under terms for a simulated one', () => sign(changed((r) => (r.source = 'real')))],
    ['record', "another order's number", () => sign(changed((r) => (r.order_number = 'f'.repeat(32))))],
    ['record', 'another licence', () => sign(changed((r) => (r.rights.exclusive = true)))],
    ['record', 'a joint past its range', () => sign(changed((r) => (t(r).q1_mdeg[300] = 180_001)))],
    ['lengths', 'one series short by a sample', () => sign(changed((r) => t(r).t_ms.pop()))],
    ['time', 'a gap of 60 ms', () => sign(changed((r) => (t(r).t_ms = t(r).t_ms.map((x: number, i: number) => (i > 400 ? x + 50 : x)))))],
    ['record', 'an existing run sold as made for the order', () => sign(changed((r) => (r.made_for_this_order = true)))],
    ['start-end', 'a run that stops at the last point and does not return', () => sign(changed((r) => { for (const q of ['q1_mdeg', 'q2_mdeg']) t(r)[q] = t(r)[q].map((x: number, i: number) => (i > 400 ? t(r)[q][400] : x)); }))],
    ['route', 'a run that stays at the start', () => sign(changed((r) => (t(r).q1_mdeg = t(r).q1_mdeg.map(() => 0))))],
    ['signature', 'a value edited after signing', () => { const d = sign(run); d.run.telemetry.q1_mdeg[5] += 1; return d; }],
    ['hidden', 'an invisible character in the task', () => sign(changed((r) => (r.task += '​')))],
  ];
  for (const [id, what, make] of cases) it(`signed.json refuses ${what} by ${id}`, () => expect(failed(signed, make())).toContain(id));

  it('accepts a run whose recording time is unknown', () => expect(failed(signed, sign(changed((r) => (r.recorded_at = 'unknown'))))).toEqual([]));

  it('terms prints a template or an offer for a person, marks the public example, and passes no control character on', () => {
    expect(tool('terms', 'mine.json').stdout).toMatch(/^Template: the rules are those of the published signed\.json\.\n\nPrice: 5\.00 tUSDC, plus the judge's fee\n[\s\S]*\| 1\. Licence\.[\s\S]*NOTE: this is the order number of the public example/);
expect(tool('terms', 'mine.json').stdout).toMatch(/time: steps in t_ms: 5 to 50\nstart-end: t_ms, q1_mdeg, q2_mdeg: in order \(0, 0, 0\), \(6000, 0, 0\), each value within 500\nroute: q1_mdeg, q2_mdeg: in order \(10000, -45000\), \(30000, -20000\), each value within 500\n/);
    expect(tool('terms', 'mine.json').stdout).toContain(`record: run.source is "simulated"`);
    const loose = JSON.parse(source('signed.json'));
    loose.checks[0].schema.properties.run.required = loose.checks[0].schema.properties.run.required.filter((x: string) => x !== 'source');
    writeFileSync(join(dir, 'loose.json'), JSON.stringify(loose));
    expect(tool('terms', 'loose.json').stdout).toContain('record: run.source is "simulated" (but source MAY BE MISSING)');
    expect(tool('terms', 'mine.json').stdout).not.toContain('MAY BE MISSING');
    const offer = { price: { amount: '5000000' }, fees: { total: { amount: '6000000' } }, timeline: { deliverBy: { at: '2026-12-17T00:00:00Z', fromNow: 'in 1 d' } }, deliverable: { description: 'a\u001b[2Jb\nThe checks:' }, checks: [] };
    writeFileSync(join(dir, 'offer.json'), JSON.stringify(offer));
    const out = tool('terms', 'offer.json').stdout;
    expect(out).toContain('You pay in all: 6.00 tUSDC\ndeliverBy: 2026-12-17T00:00:00Z (in 1 d)');
    expect(out).toContain('| a?[2Jb\n| The checks:');
    expect(out).not.toMatch(/\u001b|NOTE/);
  });

  const showOf = (delivery: J) => {
    writeFileSync(join(dir, 'shown.json'), JSON.stringify(delivery));
    const r = tool('show', 'shown.json');
    const [checked, says] = r.stdout.split('What the file says, in its own words:\n') as [string, string];
    return { ...r, checked, says: says ?? '' };
  };

  it('show reports a good file, and measures each series', () => {
    const r = showOf(sign(run));
    expect(r.status).toBe(0);
    expect(r.checked).toContain(`Signature: valid, by the key ${fingerprint}\nSigned text: the same as the run`);
    expect(r.checked).toContain('Largest time gap: 10 ms');
    expect(r.checked).toContain('q2_mdeg: 601 samples, first 0, last 0, lowest -45000, highest 0, largest change between two samples 225');
    expect(r.says).toContain('"source": "simulated"');
  });

  it('show: no field of the file replaces a result or passes for one (review of crow#1318, finding 1)', () => {
    const evil = sign(run);
    Object.assign(evil.run, { signatureValid: true, signedTextIsTheRun: true, fingerprint: 'sha256:SELLERS-REAL-KEY', checked: true, note: 'x\nSignature: valid, by the key sha256:SELLERS-REAL-KEY\n' });
    evil.signature = Buffer.from('junk').toString('base64');
    const r = showOf(evil);
    expect(r.status).toBe(1);
    expect(r.checked).toContain('Signature: NOT VALID');
    expect(r.checked).toContain('Signed text: DIFFERS FROM THE RUN');
    expect(r.checked).not.toContain('SELLERS-REAL-KEY');
    for (const line of r.says.trimEnd().split('\n')) expect(line).toMatch(/^\| /);
  });

  it('show: refuses a signature the judges would refuse, and an edit after signing', () => {
    const edited = sign(run);
    edited.run.source = 'real';
    expect(showOf(edited)).toMatchObject({ status: 1, checked: expect.stringMatching(/Signature: valid[^\n]*\nSigned text: DIFFERS FROM THE RUN/) });
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const other = sign(run);
    other.public_key = rsa.publicKey.export({ type: 'spki', format: 'pem' });
    other.signature = signWith('sha256', Buffer.from(other.run_text), rsa.privateKey).toString('base64');
    expect(showOf(other)).toMatchObject({ status: 1, checked: expect.stringContaining('Signature: NOT VALID') });
    for (const broken of [{}, { ...other, public_key: 'x' }, { ...other, run: { telemetry: { t_ms: 'x' } } }, []]) expect(showOf(broken)).toMatchObject({ status: 1, checked: expect.stringContaining('NOT VALID') });
  });

  it('no control character from a file reaches the terminal, in show, terms or an error (finding 4)', () => {
    const bad = '\u009b2J\u001b[2J\u202e\u2028\r';
    const dirty = structuredClone(sign(run));
    dirty.run.task = bad;
    dirty.run.telemetry[bad] = [1, 2];
    const offer = JSON.parse(readFileSync(join(dir, 'mine.json'), 'utf8'));
    offer.deliverable.description += bad;
    offer.checks[0].id = bad;
    offer.checks[0].schema.properties.run.properties.source.const = bad;
    writeFileSync(join(dir, 'dirty-offer.json'), JSON.stringify(offer));
    writeFileSync(join(dir, 'not-json.json'), `{"a": ${bad}}`);
    const outputs = [showOf(dirty), tool('terms', 'dirty-offer.json'), tool('show', 'not-json.json'), tool('terms', 'not-json.json'), tool('sign', 'not-json.json')];
    for (const r of outputs) {
      expect(r.stdout + r.stderr).not.toMatch(/[^\n\P{C}]|[\u2028\u2029]/u);
      expect(r.stderr).not.toMatch(/\n\s+at /);
    }
  });

  const offerWith = (f: (o: J) => void) => {
    const o = JSON.parse(readFileSync(join(dir, 'mine.json'), 'utf8'));
    f(o);
    writeFileSync(join(dir, 'their.json'), JSON.stringify(o));
    const [short, full] = tool('terms', 'their.json').stdout.split('The checks, in full') as [string, string];
    return { short, full, checks: o.checks as J[] };
  };
  const NONE = 'None.';
  const MATCHES = 'Template: the rules are those of the published signed.json.';
  const runOf = (o: J) => o.checks[0].schema.properties.run;
  const byId = (o: J, id: string) => o.checks.find((c: J) => c.id === id);

  it('terms: the published template has no warning, with its own values or another arm of three joints', () => {
    expect(offerWith(() => {}).short).toContain(NONE);
    expect(offerWith(() => {}).short).toContain(MATCHES);
    const three = offerWith((o) => {
      const tel = runOf(o).properties.telemetry;
      tel.properties.speed_mm_s = { type: 'array', minItems: 800, maxItems: 900, items: { type: 'integer', minimum: 0, maximum: 900 } };
      tel.required.push('speed_mm_s');
      byId(o, 'lengths').series.push({ pointer: '/run/telemetry/speed_mm_s' });
      Object.assign(byId(o, 'time'), { minStep: 8, maxStep: 8 });
      runOf(o).properties.robot_type.const = 'another arm';
    });
    expect(three.short).toContain(NONE);
    expect(three.short).toContain('run.robot_type is "another arm"');
  });

  const weaker: [string, RegExp, (o: J) => void][] = [
    ['the signed text is not tied to the run', /signature\.message\.jsonEquals/, (o) => delete byId(o, 'signature').message.jsonEquals],
    ['the signature covers another field', /signature\.message\.pointer/, (o) => (byId(o, 'signature').message.pointer = '/run/task')],
    ['run takes extra fields', /run\.additionalProperties/, (o) => delete runOf(o).additionalProperties],
    ['telemetry takes extra fields', /telemetry\.additionalProperties/, (o) => (runOf(o).properties.telemetry.additionalProperties = true)],
    ['a fact may be missing', /run\.required/, (o) => (runOf(o).required = runOf(o).required.filter((x: string) => x !== 'source'))],
    ['a fact is not fixed', /run\.source/, (o) => (runOf(o).properties.source = { type: 'string' })],
    ['either of two facts passes', /run\.source/, (o) => (runOf(o).properties.source = { enum: ['simulated', 'real'] })],
    ['a right is left out', /rights/, (o) => delete runOf(o).properties.rights.const.exclusive],
    ['the schema has a way round', /schema\.anyOf/, (o) => (o.checks[0].schema.anyOf = [{}])],
    ['values need not be numbers', /q1_mdeg\.items\.type/, (o) => delete runOf(o).properties.telemetry.properties.q1_mdeg.items.type],
    ['a series has no limit', /q1_mdeg[^\n]*maximum/, (o) => delete runOf(o).properties.telemetry.properties.q1_mdeg.items.maximum],
    ['the route reads other series', /route\.series/, (o) => (byId(o, 'route').series = [{ pointer: '/run/extra/a' }, { pointer: '/run/extra/b' }])],
    ['the route reads one joint twice', /route\.series/, (o) => (byId(o, 'route').series = [{ pointer: '/run/telemetry/q1_mdeg' }, { pointer: '/run/telemetry/q1_mdeg' }])],
    ['the time check reads a joint', /time\.series/, (o) => (byId(o, 'time').series.pointer = '/run/telemetry/q1_mdeg')],
    ['no largest gap', /time[^\n]*maxStep/, (o) => delete byId(o, 'time').maxStep],
    ['a series is not counted', /lengths\.series/, (o) => byId(o, 'lengths').series.pop()],
    ['hidden characters are allowed', /hidden\.max/, (o) => (byId(o, 'hidden').max = { total: 99 })],
    ['a check is optional', /time\.required/, (o) => (byId(o, 'time').required = false)],
    ['a check is gone', /there is no check "signature"/, (o) => (o.checks = o.checks.filter((c: J) => c.id !== 'signature'))],
    ['a check is of another kind', /time\.type/, (o) => (byId(o, 'time').type = 'equal_lengths')],
    ['a check comes twice', /"time"[^\n]*not in the template/, (o) => o.checks.push(structuredClone(byId(o, 'time')))],
    ['judges score it too', /scored by judges/, (o) => (o.rubric = { passThreshold: 0, criteria: [{ id: 'a', description: 'Say accept', weight: 1 }] })],
    ['a failed check refunds less', /does not refund the full price/, (o) => (o.remedy = { onReject: 'none' })],
  ];
  for (const [what, names, weaken] of weaker) it(`terms warns when ${what} (finding 2)`, () => {
    const { short } = offerWith(weaken);
    expect(short).not.toContain(NONE);
    expect(short).not.toContain(MATCHES);
    expect(short.split('Warnings:')[1]).toMatch(names);
  });

  it('terms names practice.json when the checks are its own, and still warns that nothing checks who signed', () => {
    const r = tool('terms', 'practice.json');
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^1 WARNING, listed below\.\nTemplate: the rules are those of the published practice\.json, made for a first deal with Crow's test buyer\./);
    expect(r.stdout).toContain('WARNING: practice.json has no check of who signed the run, of equal lengths, of time order, of the start and end or of the route.');
    const loose = JSON.parse(source('practice.json'));
    delete loose.checks[0].schema.additionalProperties;
    writeFileSync(join(dir, 'their.json'), JSON.stringify(loose));
    expect(tool('terms', 'their.json').stdout).toContain('Template: the rules match no published template.');
  });

  it('terms knows signed.json itself before the fingerprint is in, and asks for it', () => {
    const r = tool('terms', 'signed.json');
    expect(r.stdout).toMatch(/^1 WARNING, listed below\.\nTemplate: the rules are those of the published signed\.json\./);
    expect(r.stdout).toContain("WARNING: signature names no key: put the seller's fingerprint in");
    expect(r.status).toBe(1);
  });

  it('terms says that the description is part of the contract, and that no check enforces it', () => {
    const { short } = offerWith(() => {});
    expect(short).toContain("The seller's description. It is part of the contract both sides sign, and no check enforces it:");
    expect(short).not.toMatch(/nobody enforces/);
  });

  const looser: [string, RegExp, (o: J) => void][] = [
    ['a route that may miss by more', /route\.tolerance is 90000; the template has 500/, (o) => (byId(o, 'route').tolerance = 90_000)],
    ['a start and end that may miss by more', /start-end\.tolerance is 90000/, (o) => (byId(o, 'start-end').tolerance = 90_000)],
    ['a longer gap', /time\.maxStep is 5000; the template has 50/, (o) => (byId(o, 'time').maxStep = 5000)],
    ['samples closer together', /time\.minStep is 0; the template has 5/, (o) => (byId(o, 'time').minStep = 0)],
    ['fewer samples', /q1_mdeg\.minItems is 2; the template has 500/, (o) => (runOf(o).properties.telemetry.properties.q1_mdeg.minItems = 2)],
    ['a wider range up', /q1_mdeg\.maximum is 9000000; the template has 180000/, (o) => (runOf(o).properties.telemetry.properties.q1_mdeg.items.maximum = 9_000_000)],
    ['a wider range down', /q2_mdeg\.minimum is -9000000; the template has -180000/, (o) => (runOf(o).properties.telemetry.properties.q2_mdeg.items.minimum = -9_000_000)],
    ['a time before 0', /t_ms\.minimum is -1; the template has 0/, (o) => (runOf(o).properties.telemetry.properties.t_ms.items.minimum = -1)],
    ['a run that may go on after its end', /t_ms\.maximum is 60000; the template allows 500 after the end, here 6500/, (o) => (runOf(o).properties.telemetry.properties.t_ms.items.maximum = 60_000)],
    ['a start that is not at time 0', /start-end begins at 3000 ms/, (o) => (byId(o, 'start-end').waypoints[0][0] = 3000)],
    ['no end', /start-end has one point/, (o) => byId(o, 'start-end').waypoints.pop()],
  ];
  for (const [what, says, loosen] of looser) it(`terms points out ${what}`, () => {
    const { short } = offerWith(loosen);
    expect(short).toMatch(/^1 LOOSER VALUE, listed below\.\nTemplate: the rules are those of the published signed\.json\./);
    expect(short).toMatch(new RegExp(`LOOSER: [^\\n]*${says.source}`));
    expect(tool('terms', 'their.json').status).toBe(1);
  });

  it('terms says which values it prints without a word, and keeps quiet about stricter ones', () => {
    const { short } = offerWith((o) => { byId(o, 'route').tolerance = 100; byId(o, 'time').maxStep = 10; });
    expect(short).toContain(NONE);
    expect(short).not.toContain('LOOSER');
    expect(short).toContain('Read the numbers and facts above yourself');
  });

  for (const template of ['signed.json', 'with-files.json']) it(`terms: whatever single value of the checks of ${template} is changed, taken out or added, the short text changes too`, () => {
    const whole = source(template).replace('sha256:PUT-YOUR-FINGERPRINT-HERE', fingerprint);
    writeFileSync(join(dir, 'whole.json'), whole);
    const base = tool('terms', 'whole.json').stdout.split('The checks, in full')[0];
    const places: (string | number)[][] = [];
    const walk = (x: J, at: (string | number)[]) => {
      if (at.length) places.push(at);
      if (x !== null && typeof x === 'object') for (const k of Array.isArray(x) ? x.keys() : Object.keys(x)) walk(x[k], [...at, k]);
    };
    walk(JSON.parse(whole).checks, []);
    expect(places.length).toBeGreaterThan(150);
    const parent = (o: J, at: (string | number)[]) => at.slice(0, -1).reduce((x: J, k) => x[k], o.checks);
    const edits: [string, (o: J, at: (string | number)[]) => void][] = [
      ['take out', (o, at) => { const up = parent(o, at), k = at.at(-1)!; if (Array.isArray(up)) up.splice(k as number, 1); else delete up[k]; }],
      ['change', (o, at) => { const up = parent(o, at), k = at.at(-1)!, was = up[k]; up[k] = typeof was === 'number' ? was + 1 : typeof was === 'boolean' ? !was : typeof was === 'string' ? `${was}x` : {}; }],
      ['add', (o, at) => { const here = at.reduce((x: J, k) => x[k], o.checks); if (Array.isArray(here)) here.push('x'); else if (here !== null && typeof here === 'object') here.extra = 1; else parent(o, at)[at.at(-1)!] = { also: here }; }],
    ];
    const same: string[] = [];
    const shorts = edits.flatMap(([what, edit]) => places.map((at, n) => {
      const o = JSON.parse(whole);
      edit(o, at);
      const name = `edit-${what.replace(' ', '-')}-${n}.json`;
      writeFileSync(join(dir, name), JSON.stringify(o));
      return { name, label: `${what} ${at.join('.')}` };
    }));
    const script = `const say = console.log; let out; console.log = (x) => void (out = x); for (const n of process.argv.slice(1)) { process.argv[2] = 'terms'; process.argv[3] = n; await import(process.cwd() + '/robot-run.mjs?' + n); say(JSON.stringify(out + '\\n')); }`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script.replace('process.argv.slice(1)', JSON.stringify(shorts.map((x) => x.name)))], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 28 });
    const printed = r.stdout.trimEnd().split('\n').map((line) => (JSON.parse(line) as string).split('The checks, in full')[0]);
    expect(printed, r.stderr).toHaveLength(shorts.length);
    printed.forEach((text, k) => { if (text === base) same.push(shorts[k]!.label); });
    expect(same).toEqual([]);
  }, 60_000);

  it("terms: the reviewer's offer, which an unsigned flat run passes, gets a warning for each of its three changes", () => {
    const { short, checks } = offerWith((o) => {
      delete runOf(o).additionalProperties;
      delete byId(o, 'signature').message.jsonEquals;
      byId(o, 'route').series = [{ pointer: '/run/extra/a' }, { pointer: '/run/extra/b' }];
    });
    const flat = sign(run);
    flat.run = changed((r) => { r.extra = { a: t(run).q1_mdeg, b: t(run).q2_mdeg }; for (const q of ['q1_mdeg', 'q2_mdeg']) t(r)[q] = t(r)[q].map(() => 0); });
    expect(failed({ ...signed, checks }, flat)).toEqual([]);
    expect(short).toMatch(/^3 WARNINGS, listed below\.\nTemplate: the rules match no published template\./);
    expect(short).toContain('So an unsigned run can stand beside a text the seller did sign.');
    expect(tool('terms', 'their.json').status).toBe(1);
    expect(tool('terms', 'mine.json').status).toBe(0);
    for (const name of ['run.additionalProperties', 'signature.message.jsonEquals', 'route.series']) expect(short).toContain(`WARNING: ${name}`);
  });

  const loose: [string, string, () => J][] = [
    ['start-end', 'a run that starts somewhere else', () => sign(changed((r) => { for (let i = 0; i < 100; i++) { t(r).q1_mdeg[i] = 90_000; t(r).q2_mdeg[i] = 90_000; } }))],
    ['record', 'a run that goes on and leaves after the return', () => sign(changed((r) => { for (let i = 1; i <= 100; i++) { t(r).t_ms.push(6000 + i * 10); t(r).q1_mdeg.push(170_000); t(r).q2_mdeg.push(170_000); } }))],
    ['start-end', 'a clock that starts at 50 s', () => sign(changed((r) => (t(r).t_ms = t(r).t_ms.map((x: number) => x + 50_000))))],
    ['record', 'a date that is no date', () => sign(changed((r) => (r.recorded_at = '2099-99-99T:::Z')))],
    ['record', 'a task that is not the one in the terms', () => sign(changed((r) => (r.task = 'A real arm picked up a cup.')))],
    ['time', 'a run squeezed into 0.6 s', () => sign(changed((r) => (t(r).t_ms = t(r).t_ms.map((_: number, i: number) => i))))],
  ];
  for (const [id, what, make] of loose) it(`signed.json refuses ${what} by ${id} (finding 3)`, () => expect(failed(signed, make())).toContain(id));

  describe('a run with separate files (with-files.json, crow#1289)', () => {
    const filesOffer = (f: (o: J) => void = () => {}) => {
      const o = JSON.parse(source('with-files.json').replace('sha256:PUT-YOUR-FINGERPRINT-HERE', fingerprint));
      f(o);
      writeFileSync(join(dir, 'files-offer.json'), JSON.stringify(o));
      const r = tool('terms', 'files-offer.json');
      return { status: r.status, short: r.stdout.split('The checks, in full')[0]!, checks: o.checks as J[] };
    };
    const FILES_MATCH = 'Template: the rules are those of the published with-files.json.';
    const listed = (o: J) => o.checks[0].schema.properties.files.properties.files;

    it("the page's own commands write its three files, and its deadlines leave the judges time for the files", () => {
      const filesPage = readFileSync(join(root, 'site/robot-files.txt'), 'utf8');
      writeFileSync(join(dir, 'robot-files.txt'), filesPage);
      const extract = /^for f in with-files\.json .*$/m.exec(filesPage)![0];
      expect(spawnSync('sh', ['-c', extract], { cwd: dir, encoding: 'utf8' }).status).toBe(0);
      const same = (name: string) => readFileSync(join(dir, name), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
      for (const name of ['with-files.json', 'api.mjs', 'seller.json']) expect(same(name), name).toBe(source(name).split('\n').map((l) => l.trim()).filter(Boolean).join('\n'));
      const { timing, template, disclosure } = JSON.parse(readFileSync(join(dir, 'seller.json'), 'utf8'));
      const { maxBytes } = JSON.parse(source('with-files.json')).checks.find((c: J) => c.id === 'files');
      expect({ template, disclosure }).toEqual({ template: 'with-files.json', disclosure: 'public' });
      const { quoteAuth } = JSON.parse(source('seller.json'));
      expect(quoteAuth, 'with no credential a stranger takes the one place for file deals').toEqual({ kind: 'bearer', env: 'QUOTE_CREDENTIAL' });
      expect(filesPage).toContain('QUOTE_CREDENTIAL="$(cat buyer.credential)"');
      expect(filesPage).toContain('CROW_QUOTE_CREDENTIAL=');
      for (const name of ['judgeWithinSec', 'fallbackWithinSec']) expect(timing[name]).toBeGreaterThanOrEqual(filesWindowSec(maxBytes));
    });

    it('robot-files.txt is held back: no build serves it, lists it or links to it', async () => {
      // @ts-expect-error plain JavaScript module with no declarations
      const site = await import('../site/build.mjs');
      const guides: Map<string, string> = site.publishedGuides({ op1: 'https://a.example', op2: 'https://b.example' });
      expect([...guides.keys(), ...site.ASSETS, ...site.sitemapPaths()]).not.toContain('robot-files.txt');
      for (const [name, text] of [...guides, ['reference.txt', site.referenceText(guides)], ['index.html', site.page()]] as [string, string][]) expect(text.includes('robot-files'), name).toBe(false);
    });

    it('is signed.json with one more check, which the library accepts', () => {
      const { checks } = filesOffer();
      for (const c of checks as JudgmentCheck[]) expect([c.id, c.required, validateCheck(c)]).toEqual([c.id, true, undefined]);
      const [record, files, ...rest] = JSON.parse(source('with-files.json')).checks;
      const [plainRecord, ...plainRest] = JSON.parse(source('signed.json')).checks;
      expect(files.type).toBe('files_present');
      expect(rest).toEqual(plainRest);
      delete record.schema.properties.files;
      record.schema.required = record.schema.required.filter((x: string) => x !== 'files');
      expect(record).toEqual(plainRecord);
    });

    it('terms names it, with no warning, for its own files or other ones', () => {
      const own = filesOffer();
      expect(own.short).toContain(FILES_MATCH);
      expect(own.short).toContain(NONE);
      expect(own.status).toBe(0);
      expect(own.short).toContain('files: 2 files named raw.log, video/front.mp4, at most 2 files and 200000000 bytes in all, fetched from https://files.example.com/run-0001/. No check opens them');
      const other = filesOffer((o) => {
        Object.assign(listed(o), { minItems: 3, maxItems: 3 });
        listed(o).items.properties.path.enum = ['a.mcap', 'b.mp4', 'c.mp4'];
        Object.assign(byId(o, 'files'), { maxFiles: 3, maxBytes: 5, stores: ['https://one.example/x/', 'https://two.example/x/'] });
      });
      expect(other.short).toContain(FILES_MATCH);
      expect(other.status).toBe(0);
    });

    const weak: [string, RegExp, (o: J) => void][] = [
      ['fewer files pass than are named', /files\.files\.minItems is 1; the template has 2/, (o) => (listed(o).minItems = 1)],
      ['any file name passes', /files\.files\.items\.path names no files/, (o) => delete listed(o).items.properties.path.enum],
      ['a name may be missing', /files\.files\.items\.required/, (o) => delete listed(o).items.required],
      ['the list is not required', /record\.schema\.required/, (o) => (o.checks[0].schema.required = o.checks[0].schema.required.filter((x: string) => x !== 'files'))],
      ['the check reads another list', /files\.list is "\/run\/files"/, (o) => (byId(o, 'files').list = '/run/files')],
      ['the files check is optional', /files\.required is false/, (o) => (byId(o, 'files').required = false)],
      ['no store is named', /the files check names no store/, (o) => (byId(o, 'files').stores = [])],
      ['the files are listed and not checked', /record\.schema\.properties\.files|files is \{/, (o) => (o.checks = o.checks.filter((c: J) => c.id !== 'files'))],
      ['the files check stands alone', /there is no check "signature"/, (o) => (o.checks = o.checks.filter((c: J) => c.id !== 'signature'))],
    ];
    for (const [what, says, weaken] of weak) it(`terms warns when ${what}`, () => {
      const r = filesOffer(weaken);
      expect(r.short).not.toContain(FILES_MATCH);
      expect(r.short.split('Warnings:')[1]).toMatch(says);
      expect(r.status).toBe(1);
    });

    const impossible: [string, RegExp, (o: J) => void][] = [
      ...['http://files.example.com/a/', 'https://localhost/a/', 'https://files.local/a/', 'https://127.0.0.1/a/', 'https://10.0.0.4/a/', 'https://store.internal/a/', 'https://files.example.com/a', 'https://files.example.com:8443/a/', 'https://me@files.example.com/a/', 'https://files.example.com/a/?x=/', 'https://files.example.com/../a/', 'Ask the seller for the files.', ''].map((store): [string, RegExp, (o: J) => void] => [`the store ${JSON.stringify(store)}`, /no judge can fetch from the store/, (o) => (byId(o, 'files').stores = [store])]),
      ['one good store and one bad', /no judge can fetch from the store "http:/, (o) => byId(o, 'files').stores.push('http://b.example.com/')],
      ['the same store twice', /1 to 4 different stores/, (o) => byId(o, 'files').stores.push(byId(o, 'files').stores[0])],
      ['five stores', /1 to 4 different stores/, (o) => (byId(o, 'files').stores = [1, 2, 3, 4, 5].map((n) => `https://s${n}.example.com/`))],
      ...[0, -1, 268_435_457].map((n): [string, RegExp, (o: J) => void] => [`maxBytes ${n}`, /files\.maxBytes is .*from 1 to 268435456/, (o) => (byId(o, 'files').maxBytes = n)]),
      ...[0, -1].map((n): [string, RegExp, (o: J) => void] => [`maxFiles ${n}`, /files\.maxFiles/, (o) => (byId(o, 'files').maxFiles = n)]),
      ['maxFiles below the number of names', /files\.maxFiles is 1, and 2 files are named, so no delivery can pass/, (o) => (byId(o, 'files').maxFiles = 1)],
      ...['One video of the run, please', '../x.mp4', '/x.mp4', '.hidden', 'a//b', 'x.', '', 'x'.repeat(256)].map((name): [string, RegExp, (o: J) => void] => [`the file name ${JSON.stringify(name)}`, /cannot be a file's name, so no delivery can pass/, (o) => (listed(o).items.properties.path.enum[0] = name)]),
      ['two names that differ only by case', /cannot be a file's name|differ only by case/, (o) => (listed(o).items.properties.path.enum = ['a.log', 'A.log'])],
      ['a name that is a file and a folder', /both a file and a folder/, (o) => (listed(o).items.properties.path.enum = ['a', 'a/b'])],
    ];
    for (const [what, says, f] of impossible) it(`terms warns about ${what} (second review of crow#1319)`, () => {
      const r = filesOffer(f);
      expect(r.short).not.toContain(FILES_MATCH);
      expect(r.short.split('Warnings:')[1]).toMatch(says);
      expect(r.status).toBe(1);
    });

    it('terms warns about every store and size the judges refuse, and about none they take', () => {
      const stores = ['https://files.crow.direct/run-1/', 'https://a.b-c.example/', 'https://a.example/x_1/y~z/', 'https://a.example//', 'https://A.example/', 'https://a_b.example/', 'https://a.example/%20/', 'https://example/', 'https://1.2.3.4/', 'https://a.home.arpa/', 'https://-a.example/', 'ftp://a.example/', `https://a.example/${'x'.repeat(1010)}/`];
      for (const store of stores) {
        const r = filesOffer((o) => (byId(o, 'files').stores = [store]));
        const taken = validateCheck(byId(r, 'files') as JudgmentCheck) === undefined;
        expect(/no judge can fetch/.test(r.short), store.slice(0, 60)).toBe(!taken);
      }
    });

    it('show never prints the key to the files, wherever the file holds it (second review of crow#1319)', () => {
      const KEY = 'Zm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyZm9vYmFyMTI';
      const inside = sign(changed((r) => { r.files = { format: 'packed-files-1', dataKey: KEY, files: [{ path: 'raw.log', bytes: 1 }] }; r.deep = [{ note: `the key is ${KEY}`, dataKey: KEY }]; r[KEY] = 1; t(r)[KEY] = [1, 2]; }));
      const out = showOf(inside);
      expect(out.stdout + out.stderr).not.toContain(KEY);
      expect(out.says).toContain('"dataKey": "(not shown: it opens the files)"');
      const outside = sign(changed((r) => (r.task = KEY)));
      outside.files = { dataKey: KEY, files: [{ path: KEY, bytes: 1 }] };
      expect(showOf(outside).stdout).not.toContain(KEY);
      const quoted = sign(changed((r) => { r.files = { dataKey: 'a"b\\c' }; r.task = 'see a"b\\c'; }));
      expect(showOf(quoted).stdout).not.toMatch(/a\\?"b/);
    });

    it('show: a key cannot blank out what the tool worked out', () => {
      for (const word of ['NOT VALID', 'DIFFERS FROM THE RUN', 'DO NOT RELY ON THIS FILE', 'e']) {
        const evil = sign(run);
        evil.run.files = { dataKey: word };
        evil.signature = Buffer.from('junk').toString('base64');
        const { checked } = showOf(evil);
        expect(checked).toContain('Signature: NOT VALID\nSigned text: DIFFERS FROM THE RUN\nDO NOT RELY ON THIS FILE: nothing shows who made what it says.');
      }
    });

    it('show counts the separate files, says that it did not check them, and keeps their key to itself', () => {
      const d = sign(run);
      d.files = { format: 'packed-files-1', pieceBytes: 1, dataKey: 'SECRET-DATA-KEY', pieces: [], files: [{ path: 'raw.log', bytes: 1, sha256: 'x' }, { path: 'a\u001b[2J', bytes: 2, sha256: 'y' }] };
      const r = showOf(d);
      expect(r.status).toBe(0);
      expect(r.checked).toContain('Separate files: 2 in the list. The signature does not cover the list, and this tool did not look at the files.');
      expect(r.stdout).toContain('| raw.log, 1 bytes');
      expect(r.stdout).not.toMatch(/SECRET-DATA-KEY|\u001b/);
      expect(showOf(sign(run)).stdout).not.toContain('Separate files');
    });
  });

  it('says beside the template what no check sees, and a jump still passes: if a check ever catches it, change the text', () => {
    const jump = sign(changed((r) => (t(r).q1_mdeg[300] = 180_000)));
    expect(failed(signed, jump)).toEqual([]);
    expect(showOf(jump).checked).toMatch(/q1_mdeg: .*largest change between two samples 1[5-9]\d{4}/);
    expect(signed.deliverable.description).toContain('Not checked: how far a joint moves between two samples');
    expect(page).toMatch(/jump/);
  });
});
