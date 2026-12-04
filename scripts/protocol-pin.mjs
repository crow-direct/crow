import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
export const PIN_PATH = join(ROOT, 'spec', 'protocol.pin.json');
export const FILES = ['protocol.md', 'lineage.md', 'standards.md'];
export const UPDATE = 'node scripts/protocol-pin.mjs --update <tag>';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function shapeProblems(pin) {
  const problems = [];
  if (!pin || typeof pin !== 'object') return ['the pin is not a JSON object'];
  if (!/^[\w.-]+\/[\w.-]+$/.test(pin.repository ?? '')) problems.push('repository must be "owner/name"');
  if (!/^v0\.2\d{4}$/.test(pin.tag ?? '')) problems.push('tag must look like v0.2NNNN');
  if (!/^[0-9a-f]{40}$/.test(pin.commit ?? '')) problems.push('commit must be a 40-character lowercase hex SHA-1');
  const files = pin.files && typeof pin.files === 'object' ? pin.files : {};
  for (const f of FILES) if (!/^[0-9a-f]{64}$/.test(files[f] ?? '')) problems.push(`files["${f}"] must be a 64-character lowercase hex SHA-256`);
  for (const f of Object.keys(files)) if (!FILES.includes(f)) problems.push(`files["${f}"] is not one of ${FILES.join(', ')}`);
  return problems;
}

export async function checkPin(pin, { resolveTag, fetchFile }) {
  const problems = shapeProblems(pin);
  if (problems.length) return problems;
  const tagCommit = await resolveTag(pin.repository, pin.tag);
  if (!tagCommit) problems.push(`tag ${pin.tag} does not exist in ${pin.repository}`);
  else if (tagCommit !== pin.commit) problems.push(`tag ${pin.tag} points to ${tagCommit}, the pin names ${pin.commit}`);
  for (const f of FILES) {
    const got = sha256(await fetchFile(pin.repository, pin.commit, f));
    if (got !== pin.files[f]) problems.push(`${f} at ${pin.commit.slice(0, 12)} has SHA-256 ${got}, the pin names ${pin.files[f]}`);
  }
  return problems;
}

export function gitResolveTag(repository, tag) {
  const out = execFileSync('git', ['ls-remote', '--tags', `https://github.com/${repository}.git`, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], { encoding: 'utf8' });
  const lines = out.trim().split('\n').filter(Boolean).map((l) => l.split('\t'));
  const peeled = lines.find(([, ref]) => ref.endsWith('^{}'));
  return (peeled ?? lines[0])?.[0] ?? null;
}

export async function httpFetchFile(repository, commit, file) {
  const url = `https://raw.githubusercontent.com/${repository}/${commit}/${file}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function buildPin(repository, tag, { resolveTag, fetchFile }) {
  const commit = await resolveTag(repository, tag);
  if (!commit) throw new Error(`tag ${tag} does not exist in ${repository}`);
  const files = {};
  for (const f of FILES) files[f] = sha256(await fetchFile(repository, commit, f));
  return { repository, tag, commit, files };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const io = { resolveTag: gitResolveTag, fetchFile: httpFetchFile };
  const pin = JSON.parse(readFileSync(PIN_PATH, 'utf8'));
  const i = process.argv.indexOf('--update');
  if (i >= 0) {
    const tag = process.argv[i + 1];
    if (!tag) { console.error(`usage: ${UPDATE}`); process.exit(2); }
    const next = await buildPin(pin.repository, tag, io);
    writeFileSync(PIN_PATH, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`Protocol pin: spec/protocol.pin.json now names ${next.repository} ${next.tag} at ${next.commit}.`);
  } else {
    const problems = await checkPin(pin, io);
    if (problems.length) {
      console.error(`Protocol pin: fail: ${problems.join('; ')}. To pin a published tag, run: ${UPDATE}`);
      process.exit(1);
    }
    console.log(`Protocol pin: pass: ${pin.repository} ${pin.tag} at ${pin.commit}; ${FILES.length} files match their SHA-256.`);
  }
}
