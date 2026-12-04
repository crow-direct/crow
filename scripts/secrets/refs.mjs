import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const PART = '[a-z0-9][a-z0-9-]*';
const VAULT_PART = '[A-Za-z0-9][A-Za-z0-9-]*';
const REF = new RegExp(`^op://(${VAULT_PART})/(${PART})/(${PART})$`);
const NAME = /^[A-Z][A-Z0-9_]*$/;
export const isName = (n) => NAME.test(n);
export const PLAIN = Object.freeze({
  HOLDBACK_OPENAI_COMPATIBLE_BASE_URL: 'https://api.deepseek.com',
  HOLDBACK_AGENT_OPENAI_COMPATIBLE_BASE_URL: 'https://api.deepseek.com',
});
export const VAULT = 'crow';
export const VAULTS = Object.freeze({ 'dev-host.refs': 'crow-agents', 'selection-bench-openai.refs': 'Engineering' });
export const vaultFor = (file) => (Object.hasOwn(VAULTS, basename(String(file))) ? VAULTS[basename(String(file))] : VAULT);
export const FIELD = 'credential';

export function parseRefs(text, file) {
  const entries = [];
  const errors = [];
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const at = `${file}:${i + 1}`;
    const eq = line.indexOf('=');
    const name = eq > 0 ? line.slice(0, eq) : '';
    if (!NAME.test(name)) return void errors.push(`${at}: not NAME=value with an upper-case NAME`);
    const value = line.slice(eq + 1);
    const m = REF.exec(value);
    if (m) {
      const vault = vaultFor(file);
      if (m[1] !== vault) return void errors.push(`${at}: ${name} names vault "${m[1]}", not "${vault}"`);
      if (m[3] !== FIELD) return void errors.push(`${at}: ${name} names field "${m[3]}", not "${FIELD}"`);
      entries.push({ name, file, line: i + 1, ref: { vault: m[1], item: m[2], field: m[3] } });
    } else if (Object.hasOwn(PLAIN, name) && PLAIN[name] === value) {
      entries.push({ name, file, line: i + 1, plain: value });
    } else {
      errors.push(`${at}: ${name} is neither an op://${vaultFor(file)}/<item>/<field> reference nor allowed plain configuration`);
    }
  });
  return { entries, errors };
}

export function refsFiles(path) {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).filter((f) => f.endsWith('.refs')).sort().map((f) => join(path, f));
}

export function loadRefs(paths) {
  const all = [];
  const errors = [];
  const missing = paths.filter((p) => !existsSync(p));
  for (const p of missing) errors.push(`${p}: no such file or folder`);
  for (const p of paths.filter((x) => !missing.includes(x)).flatMap(refsFiles)) {
    if (basename(p).startsWith('.env')) { errors.push(`${p}: a references file never has a name starting with .env`); continue; }
    const r = parseRefs(readFileSync(p, 'utf8'), p);
    all.push(...r.entries);
    errors.push(...r.errors);
  }
  const byName = new Map();
  const byItem = new Map();
  for (const e of all) {
    const where = e.ref ? `op://${e.ref.vault}/${e.ref.item}/${e.ref.field}` : `plain:${e.plain}`;
    const seen = byName.get(e.name);
    if (seen !== undefined && seen !== where) errors.push(`${e.file}:${e.line}: ${e.name} points elsewhere in another file`);
    byName.set(e.name, where);
    if (e.ref) {
      const key = `${e.ref.vault}/${e.ref.item}`;
      const other = byItem.get(key);
      if (other !== undefined && other !== e.name) errors.push(`${e.file}:${e.line}: item ${e.ref.item} serves both ${other} and ${e.name}`);
      byItem.set(key, e.name);
    }
  }
  const first = new Map();
  for (const e of all) if (!first.has(e.name)) first.set(e.name, e);
  return { entries: [...first.values()], errors };
}

export function lengthClass(v) {
  if (v === undefined) return 'not set';
  if (v === '') return 'empty';
  if (v.startsWith('op://')) return 'still a reference';
  return v.length < 20 ? 'short' : 'plausible';
}

export function redact(text, values) {
  let out = text;
  for (const v of [...values].filter((x) => x.length >= 4).sort((a, b) => b.length - a.length)) out = out.split(v).join('[redacted]');
  return out;
}
