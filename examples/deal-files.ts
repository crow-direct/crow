import { closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ENDINGS: ReadonlyMap<unknown, string> = new Map([['text/csv', 'csv'], ['application/json', 'json'], ['text/markdown', 'md']]);
const RECORD_WITHIN_MS = 30_000;
const MOST_RECORDS = 100;
const KEY_STORE_FILE = /^0x[0-9a-f]{40}(\.[a-z-]+)*\.json(\.tmp)?$/;
const NO_HARD_LINKS: ReadonlySet<unknown> = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']);

export interface WorkSaved {
  work: string | null;
  problems?: string[];
}

export interface RecordSaved {
  commitmentId: string;
  file: string | null;
  checks?: { passed: number; failed: string[]; notRun: string[] };
  disagreements?: string[];
  problems?: string[];
}

export interface Deal {
  store: string;
  commitmentId: string;
}

const codeOf = (e: unknown) => {
  const c = (e as NodeJS.ErrnoException)?.code;
  return typeof c === 'string' && /^E[A-Z]+$/.test(c) ? c : null;
};
const coded = (e: unknown) => (codeOf(e) ? ` (${codeOf(e)})` : '');

function ready(d: Deal): { folder: string; id: string } | { problem: string } {
  const id = d.commitmentId.toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(id)) return { problem: 'the commitment ID is not 0x and 64 hex digits' };
  const folder = `${resolve(d.store)}-files`;
  try {
    const store = statSync(d.store);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const at = lstatSync(folder);
    if (!at.isDirectory()) return { problem: `${folder} is a link or a file, not a folder of its own` };
    if (at.uid !== store.uid || (at.mode & ~store.mode & 0o077) !== 0) return { problem: `${folder} is another user's, or open to other users where the key store is not: set its mode to 700 if it is yours, or move it away` };
    if (readdirSync(folder).some((name) => KEY_STORE_FILE.test(name))) return { problem: `${folder} holds a key store's files: give this deal a key store of another name` };
  } catch (e) { return { problem: `${folder} cannot be used${coded(e)}` }; }
  return { folder, id };
}

function writeInPlace(path: string, text: string): boolean {
  try {
    writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (e) {
    if (codeOf(e) === 'EEXIST') return false;
    rmSync(path, { force: true });
    throw e;
  }
}

function writeNew(path: string, text: string): boolean {
  const part = `${path}.part-${Math.random().toString(36).slice(2, 10)}`;
  try {
    if (!writeInPlace(part, text)) throw new Error('a part file of that name is there');
    try {
      linkSync(part, path);
      return true;
    } catch (e) {
      if (codeOf(e) === 'EEXIST') return false;
      if (!NO_HARD_LINKS.has(codeOf(e))) throw e;
      return writeInPlace(path, text);
    }
  } finally { rmSync(part, { force: true }); }
}

function holds(path: string, bytes: Buffer): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const at = fstatSync(fd);
    return at.isFile() && at.size === bytes.length && readFileSync(fd).equals(bytes);
  } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
}

const sha256 = async (text: string) => `sha256:${Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex')}`;

export function kept(store: string, commitmentId: string): { work: boolean; record: boolean } {
  const folder = `${resolve(store)}-files`;
  const id = commitmentId.toLowerCase();
  const names = existsSync(folder) ? readdirSync(folder).filter((n) => !n.includes('.part-')) : [];
  return { work: names.some((n) => n.startsWith(`${id}.work.`)), record: names.some((n) => n.startsWith(`${id}.record`) && n.endsWith('.json')) };
}

export async function saveWork(d: Deal & { work: string | null; format?: unknown; signedSha256?: unknown }): Promise<WorkSaved> {
  if (d.work === null) return { work: null };
  const no = (problem: string): WorkSaved => ({ work: null, problems: [`the work was not saved: ${problem}`] });
  try {
    let text = d.work;
    if (d.signedSha256 !== undefined) {
      const signed = String(d.signedSha256);
      if ((await sha256(text)) !== signed) {
        text = `﻿${d.work}`;
        if ((await sha256(text)) !== signed) return no("its text does not hash to the signed delivery's hash");
      }
    }
    const at = ready(d);
    if ('problem' in at) return no(at.problem);
    const path = join(at.folder, `${at.id}.work.${ENDINGS.get(d.format) ?? 'txt'}`);
    if (writeNew(path, text) || holds(path, Buffer.from(text, 'utf8'))) return { work: path };
    return no(`${path} already holds something else`);
  } catch (e) { return no(`its file cannot be written${coded(e)}`); }
}

const LATE = Symbol('late');

async function within<T>(read: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof LATE>((done) => { timer = setTimeout(() => done(LATE), ms); });
  try { return await Promise.race([read, late]); } finally { clearTimeout(timer); }
}

type Summary = Required<Pick<RecordSaved, 'checks' | 'disagreements'>>;

function summary(record: { checks: Array<{ check: string; ok: boolean | null }>; disagreements: Array<{ section: string }> }): Summary {
  const names = (ok: false | null) => [...new Set(record.checks.filter((c) => c.ok === ok).map((c) => c.check))];
  return { checks: { passed: record.checks.filter((c) => c.ok === true).length, failed: names(false), notRun: names(null) }, disagreements: record.disagreements.map((x) => x.section) };
}

async function saveRecord(d: Deal & { record: () => Promise<unknown> }, ms: number): Promise<RecordSaved> {
  const commitmentId = d.commitmentId.toLowerCase();
  const no = (problem: string): RecordSaved => ({ commitmentId, file: null, problems: [`the record was not saved: ${problem}`] });
  let told: Summary;
  let text: string;
  try {
    const got = await within(d.record(), ms);
    if (got === LATE) return no(`not read within ${ms / 1000} s`);
    told = summary(got as Parameters<typeof summary>[0]);
    text = `${JSON.stringify(got, null, 2)}\n`;
  } catch { return no("it could not be built from the operators' answers"); }
  try {
    const at = ready(d);
    if ('problem' in at) return no(at.problem);
    for (let n = 1; n <= MOST_RECORDS; n++) {
      const path = join(at.folder, `${at.id}.record${n === 1 ? '' : `-${n}`}.json`);
      if (writeNew(path, text)) return { commitmentId, file: path, ...told };
    }
    return no(`${at.folder} holds ${MOST_RECORDS} records of this deal already`);
  } catch (e) { return no(`its file cannot be written${coded(e)}`); }
}

export const endProcess = () => process.stdout.write('', () => process.stderr.write('', () => process.exit(process.exitCode ?? 0)));

export function keepRecords(say: (line: { record: RecordSaved }) => void, o: { withinMs?: number; end?: () => void } = {}) {
  const saving: Array<Promise<void>> = [];
  return {
    add(d: Deal & { record: () => Promise<unknown> }, withinMs?: number): void {
      saving.push(saveRecord(d, withinMs ?? o.withinMs ?? RECORD_WITHIN_MS).then((record) => say({ record })));
    },
    async end(): Promise<void> {
      if (saving.length === 0) return;
      await Promise.all(saving);
      (o.end ?? endProcess)();
    },
  };
}
