import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseTermsYaml } from '@holdback/testkit';
import { checkDelivery } from './check-delivery.ts';
import { plain as plainLine } from './plain.ts';
import type { Hex } from 'viem';
import { dealKeyOf, fill, holdingKeyOf, loadConfig, type SellerAdapterConfig } from './seller-adapter.ts';
import { SAMPLE, SAMPLE_PRICE_UNITS, sampleAddresses, startSampleApi } from './setup-sample-api.ts';
import { FILES, formsOf, modeProblem, readKey, readState, type J } from './setup-seller.ts';
import { FORMATS, keyFileOf, readWorkFile, readyPath, refuseEnvFile, workAddresses } from './setup-work-api.ts';

const MAX_SCANNED_BYTES = 16 * 1024 * 1024;

export interface CheckResult {
  check: string;
  ok: boolean;
  detail: string;
  advisory?: true;
}
class Advice extends Error {}

const plain = (s: unknown, max = 600) => plainLine(String(s ?? '')).slice(0, max);
const STAND_IN_TOKEN = 'tUSD';
const NOT_RUN = 'not run: the configuration does not load';

function filledTerms(config: SellerAdapterConfig, scope: J): { deliverable: J; acceptance: J; fee: J } {
  const template = JSON.parse(readFileSync(config.template, 'utf8')) as J;
  const filled = fill({ deliverable: template.deliverable, checks: template.checks, rubric: template.rubric ?? { criteria: [], passThreshold: 0 } }, scope);
  return { deliverable: filled.deliverable, acceptance: { deterministicChecks: filled.checks, rubric: filled.rubric }, fee: template.fee };
}

async function sampleResultOf(scope: J): Promise<Uint8Array> {
  const api = await startSampleApi(STAND_IN_TOKEN);
  try {
    const post = async (url: string, body: J, headers: Record<string, string> = {}) => {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
      const answer = (await res.json().catch(() => null)) as J;
      if (res.status !== 200) throw new Error(`the sample API answered ${res.status} to ${new URL(url).pathname}: ${plain(answer?.detail, 200)}`);
      return answer;
    };
    const quote = await post(api.api.quote, { scope });
    if (typeof quote?.price?.token !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(String(quote?.price?.amount))) throw new Error('the sample API quoted no price in base units');
    const job = await post(api.api.start, { commitmentId: `0x${'00'.repeat(32)}`, quoteId: quote.quoteId, scope }, { 'idempotency-key': 'setup-check' });
    const res = await fetch(api.api.result.replace('{jobId}', encodeURIComponent(String(job?.jobId))), { signal: AbortSignal.timeout(10_000) });
    if (res.status !== 200) throw new Error(`the sample API answered ${res.status} for the result`);
    return new Uint8Array(await res.arrayBuffer());
  } finally {
    await api.close();
  }
}

function withoutAField(result: Uint8Array, format: string): { bytes: Uint8Array; what: string } | null {
  const text = new TextDecoder().decode(result);
  if (format === 'text/csv') {
    const lines = text.split('\n');
    const header = (lines[0] ?? '').split(',');
    if (header.length < 2) return null;
    return { bytes: new TextEncoder().encode(lines.map((l) => (l === '' ? l : l.split(',').slice(0, -1).join(','))).join('\n')), what: `its last column, ${plain(header.at(-1), 60)},` };
  }
  if (format === 'application/json') {
    const value = JSON.parse(text) as J;
    const key = value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value)[0] : undefined;
    if (key === undefined) return null;
    delete value[key];
    return { bytes: new TextEncoder().encode(JSON.stringify(value)), what: `its first field, ${plain(key, 60)},` };
  }
  return null;
}

const gone = (e: unknown): boolean => (e as NodeJS.ErrnoException)?.code === 'ENOENT';

function filesUnder(dir: string, skip: string): { files: string[]; links: string[] } {
  const files: string[] = [], links: string[] = [];
  const walk = (at: string) => {
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch (e) {
      if (gone(e) && at !== dir) return;
      throw e;
    }
    for (const entry of entries) {
      const path = join(at, entry.name);
      if (path === skip) continue;
      if (entry.isSymbolicLink()) links.push(path);
      else if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  walk(dir);
  return { files, links };
}

export interface WriteIo {
  write(path: string, data: string | Uint8Array): void;
  rename(from: string, to: string): void;
}
const WRITE_FILE_SYSTEM: WriteIo = { write: (p, d) => writeFileSync(p, d), rename: (a, b) => renameSync(a, b) };

export function writeWhole(path: string, data: string | Uint8Array, io: WriteIo = WRITE_FILE_SYSTEM): void {
  const part = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.part`;
  io.write(part, data);
  io.rename(part, path);
}

export interface ScanIo {
  size(path: string): number;
  read(path: string): string;
}
const FILE_SYSTEM: ScanIo = { size: (p) => statSync(p).size, read: (p) => readFileSync(p, 'latin1') };

export function scanFiles(files: Iterable<string>, forms: string[], io: ScanIo = FILE_SYSTEM): { read: number; large: string[]; gone: number } {
  let read = 0, vanished = 0;
  const large: string[] = [];
  for (const path of files) {
    let text: string;
    try {
      if (io.size(path) > MAX_SCANNED_BYTES) {
        large.push(path);
        continue;
      }
      text = io.read(path);
    } catch (e) {
      if (!gone(e)) throw e;
      vanished += 1;
      continue;
    }
    if (forms.some((f) => text.includes(f))) throw new Error(`${path} holds a key's value: a key belongs in ${FILES.keys}/ only. Remove it from that file`);
    read += 1;
  }
  return { read, large, gone: vanished };
}

function dealKeysOf(folder: string, key: Hex): Hex[] {
  let deals: J[] = [];
  try {
    deals = Object.values((JSON.parse(readFileSync(join(folder, FILES.journal), 'utf8')) as J).deals ?? {});
  } catch {
    return [];
  }
  return deals.map((d) => d?.terms?.nonce).filter((n): n is Hex => typeof n === 'string' && /^0x[0-9a-f]{64}$/.test(n)).map((n) => dealKeyOf(key, n));
}

export async function runChecks(folder: string, options: { work?: string | undefined } = {}): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const run = async (check: string, body: () => string | Promise<string>) => {
    try {
      results.push({ check, ok: true, detail: await body() });
    } catch (e) {
      results.push(e instanceof Advice ? { check, ok: true, advisory: true, detail: plain(e.message) } : { check, ok: false, detail: plain((e as Error).message) });
    }
  };
  const state = readState(folder);
  const own = state?.sells === 'template';

  await run('folder', () => {
    if (!state) throw new Error(`${folder} has no ${FILES.state}: run the seller command first`);
    const wrong = modeProblem(folder);
    if (wrong) throw new Error(`${wrong}: another account on this machine could read the key`);
    const ignore = existsSync(join(folder, FILES.ignore)) ? readFileSync(join(folder, FILES.ignore), 'utf8').split('\n').map((l) => l.trim()) : [];
    if (!ignore.includes('keys/')) throw new Error(`${FILES.ignore} does not cover keys/`);
    return 'keys/ is mode 700, the key file 600, and .gitignore covers keys/';
  });

  let config: SellerAdapterConfig | undefined;
  await run('configuration', () => {
    const file = join(folder, FILES.configuration);
    const loaded = loadConfig(file);
    const written = JSON.parse(readFileSync(file, 'utf8')) as J;
    if (typeof written.template !== 'string') throw new Error(`${FILES.configuration} names no template: this file carries none of its own, so name the folder's`);
    const pays = typeof written.payoutAddress === 'string' ? written.payoutAddress.toLowerCase() : undefined;
    if (!state?.payout || pays !== state.payout.address) throw new Error(`${FILES.configuration} pays ${plain(pays ?? 'the signing key, as it names no payoutAddress', 80)}, and the answer in ${FILES.state} is ${plain(state?.payout?.address ?? 'missing', 80)}: every offer would name the first. To change where you are paid, run the seller command with --payout`);
    if (state.sells === 'sample') {
      const api = written.sellerApi as J;
      const port = typeof api?.quote === 'string' && URL.canParse(api.quote) ? Number(new URL(api.quote).port) : 0;
      const own = sampleAddresses(port);
      if (!(port > 0) || Object.keys(api ?? {}).sort().join() !== 'quote,result,start' || api.quote !== own.quote || api.start !== own.start || api.result !== own.result) throw new Error(`${FILES.configuration} does not name the sample API at one port on the loopback address for all three calls, as the seller command wrote it: a job would start somewhere else`);
      for (const field of ['alerts', 'quoteAuth', 'redelivery', 'reportMapping', 'mandate', 'clubId', 'adjudicators']) if (written[field] !== undefined) throw new Error(`${FILES.configuration} sets ${field}, which a folder that sells the sample does not use: remove it`);
    }
    if (own) {
      const api = written.sellerApi as J;
      const port = typeof api?.quote === 'string' && URL.canParse(api.quote) ? Number(new URL(api.quote).port) : 0;
      if (!(port > 0) || JSON.stringify(api) !== JSON.stringify(workAddresses(port))) throw new Error(`${FILES.configuration} does not name the work API at one port on the loopback address for all three calls, as the seller command wrote it: a job would start somewhere else`);
      if (JSON.stringify(written.scope) !== '{}') throw new Error(`${FILES.configuration} sets a scope, and a folder that sells from a template takes none: run the seller command with --template again`);
      if (!state?.work || !Object.hasOwn(FORMATS, state.work.format)) throw new Error(`${FILES.state} names no price and format for the work: run the seller command with --template again`);
      for (const field of ['alerts', 'quoteAuth', 'reportMapping', 'reportSalt', 'options', 'termsRules', 'mandate', 'clubId', 'adjudicators', 'events']) if (written[field] !== undefined) throw new Error(`${FILES.configuration} sets ${field}, which a folder that sells from a template does not use: remove it`);
    }
    config = loaded;
    return `the adapter's own loader takes ${FILES.configuration}, which pays ${state.payout.address}`;
  });

  const scope = own ? {} : SAMPLE.firstScope;
  await run('template', () => {
    if (!config) throw new Error(NOT_RUN);
    const t = filledTerms(config, scope);
    const money = (amount: string) => ({ token: STAND_IN_TOKEN, amount });
    const terms = {
      schemaVersion: '0.9', clubId: 'stand-in-club', deliverable: t.deliverable, acceptance: t.acceptance, price: money(own ? state!.work!.price : SAMPLE_PRICE_UNITS),
      adjudication: { policyId: 'stand-in-policy', fee: money(typeof t.fee?.amount === 'string' ? t.fee.amount : '1000000') },
      timing: { ...config.timing, maxSubmissions: 1 }, settlement: { mode: 'guaranteed_on_decision', token: STAND_IN_TOKEN, release: 'on_decision_and_key' }, remedy: { onReject: 'full_refund' }, disclosure: { level: 'public' },
    };
    parseTermsYaml(JSON.stringify(terms), FILES.template);
    return own ? 'the template passes the bundled commitment schema' : 'the template, filled with the sample scope, passes the bundled commitment schema';
  });

  let result: Uint8Array | undefined;
  let format = '';
  if (own) {
    const ready = state?.work && Object.hasOwn(FORMATS, state.work.format) ? readyPath(folder, state.work.format) : undefined;
    const named = options.work ?? (ready !== undefined && existsSync(ready) ? ready : undefined);
    await run('work', () => {
      if (!config) throw new Error(NOT_RUN);
      if (named === undefined) throw new Advice('The checks have never run on real work. To run them on a sample of it, run check --work <file>; nothing depends on it, and the adapter runs them on the finished work before it delivers.');
      refuseEnvFile(named, '--work');
      const t = filledTerms(config, scope);
      format = String(t.deliverable?.format);
      const read = readWorkFile(named, options.work !== undefined, keyFileOf(folder));
      if (!read?.bytes) throw new Error(`${plain(named, 300)} ${read?.problem ?? 'is not there'}`);
      mkdirSync(join(folder, 'sample'), { recursive: true });
      writeWhole(join(folder, FILES.sampleTerms), `${JSON.stringify({ deliverable: t.deliverable, acceptance: t.acceptance }, null, 2)}\n`);
      const r = checkDelivery({ terms: join(folder, FILES.sampleTerms), file: named });
      if (r.exitCode !== 0) throw new Error(`the checks refuse ${plain(named, 300)}: the adapter would not deliver it. ${r.lines.filter((l) => /^Result|^ {2}FAIL|^ {2}OPEN/.test(l)).join(' ')}`);
      result = read.bytes;
      return `${read.bytes.length} bytes in ${plain(named, 300)}. ${r.lines[0] ?? ''}`;
    });
    if (named !== undefined) await run('required-field', () => {
      if (!result) throw new Error('not run: there is no sample of the work that passes');
      const cut = withoutAField(result, format);
      if (!cut) throw new Advice(`not run: a ${plain(format, 60)} file has no field this check can remove`);
      const file = join(folder, 'sample', `work-with-a-field-removed.${FORMATS[format] ?? 'txt'}`);
      writeWhole(file, cut.bytes);
      const r = checkDelivery({ terms: join(folder, FILES.sampleTerms), file });
      if (r.exitCode === 0) throw new Advice(`The work with ${cut.what} removed still passes the checks: they do not check that it is there. That is yours to decide; a buyer reads the checks before it agrees.`);
      return `the work with ${cut.what} removed fails the checks`;
    });
  }
  if (!own) await run('sample', async () => {
    if (!config) throw new Error(NOT_RUN);
    const t = filledTerms(config, scope);
    format = String(t.deliverable?.format);
    const bytes = await sampleResultOf(scope);
    mkdirSync(join(folder, 'sample'), { recursive: true });
    writeWhole(join(folder, FILES.sampleTerms), `${JSON.stringify({ deliverable: t.deliverable, acceptance: t.acceptance }, null, 2)}\n`);
    writeWhole(join(folder, FILES.sampleResult), bytes);
    const r = checkDelivery({ terms: join(folder, FILES.sampleTerms), file: join(folder, FILES.sampleResult) });
    if (r.exitCode !== 0) throw new Error(`the checks refuse the sample result. ${r.lines.filter((l) => /^Result|^ {2}FAIL|^ {2}OPEN/.test(l)).join(' ')}`);
    result = bytes;
    return `${bytes.length} bytes from the sample API. ${r.lines[0] ?? ''}`;
  });

  if (!own) await run('required-field', () => {
    if (!result) throw new Error('not run: there is no sample result that passes');
    const cut = withoutAField(result, format);
    if (!cut) throw new Error(`a ${plain(format, 60)} result has no field this check can remove`);
    writeWhole(join(folder, FILES.sampleCut), cut.bytes);
    const r = checkDelivery({ terms: join(folder, FILES.sampleTerms), file: join(folder, FILES.sampleCut) });
    if (r.exitCode !== 1) throw new Error(`the checks still pass the sample result with ${cut.what} removed: they do not check what the result holds`);
    return `the sample result with ${cut.what} removed fails the checks`;
  });

  await run('secrets', () => {
    const key = readKey(folder);
    const forms = [key, holdingKeyOf(key), ...dealKeysOf(folder, key)].flatMap(formsOf);
    const found = [folder, ...(state?.card && existsSync(state.card) ? [state.card] : [])].map((dir) => filesUnder(dir, join(folder, FILES.keys)));
    const files = new Set(found.flatMap((f) => f.files)), links = [...new Set(found.flatMap((f) => f.links))];
    const { read, large, gone: vanished } = scanFiles(files, forms);
    return `no key's value in the ${read} files read outside ${FILES.keys}/`
      + (vanished ? `; ${vanished} listed file${vanished === 1 ? ' was' : 's were'} gone when read, removed by another run in this folder` : '')
      + (large.length ? `; not read, as each is over ${MAX_SCANNED_BYTES} bytes: ${large.map((p) => plain(p, 200)).join(', ')}` : '')
      + (links.length ? `; not followed, as each is a symbolic link: ${links.map((p) => plain(p, 200)).join(', ')}` : '');
  });
  return results;
}
