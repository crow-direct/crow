import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
export const PIN_PATH = join(ROOT, 'spec', 'protocol.pin.json');
export const DOCUMENTS = {
  hold: { tag: /^v0\.[234]\d{4}$/, tagShape: 'v0.2NNNN, v0.3NNNN or v0.4NNNN', files: ['hold.md', 'lineage.md', 'standards.md'] },
  adjudication: { tag: /^adjudication-v0\.1\d{4}$/, tagShape: 'adjudication-v0.1NNNN', files: ['adjudication.md'] },
  vault: { tag: /^vault-v0\.1\d{4}$/, tagShape: 'vault-v0.1NNNN', files: ['vault.md'] },
};
export const UPDATE = 'node scripts/protocol-pin.mjs --update <tag> [<tag> ...]';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const documentForTag = (tag) => Object.keys(DOCUMENTS).find((name) => DOCUMENTS[name].tag.test(tag)) ?? null;

export function shapeProblems(pin) {
  const problems = [];
  if (!pin || typeof pin !== 'object') return ['the pin is not a JSON object'];
  if (!/^[\w.-]+\/[\w.-]+$/.test(pin.repository ?? '')) problems.push('repository must be "owner/name"');
  const docs = pin.documents && typeof pin.documents === 'object' ? pin.documents : {};
  for (const name of Object.keys(docs)) if (!DOCUMENTS[name]) problems.push(`documents["${name}"] is not one of ${Object.keys(DOCUMENTS).join(', ')}`);
  for (const [name, spec] of Object.entries(DOCUMENTS)) {
    const doc = docs[name];
    if (!doc || typeof doc !== 'object') { problems.push(`documents["${name}"] is missing`); continue; }
    if (!spec.tag.test(doc.tag ?? '')) problems.push(`${name}: tag must look like ${spec.tagShape}`);
    if (!/^[0-9a-f]{40}$/.test(doc.commit ?? '')) problems.push(`${name}: commit must be a 40-character lowercase hex SHA-1`);
    const files = doc.files && typeof doc.files === 'object' ? doc.files : {};
    for (const f of spec.files) if (!/^[0-9a-f]{64}$/.test(files[f] ?? '')) problems.push(`${name}: files["${f}"] must be a 64-character lowercase hex SHA-256`);
    for (const f of Object.keys(files)) if (!spec.files.includes(f)) problems.push(`${name}: files["${f}"] is not one of ${spec.files.join(', ')}`);
  }
  return problems;
}

export async function checkPin(pin, { resolveTag, fetchFile }) {
  const problems = shapeProblems(pin);
  if (problems.length) return problems;
  for (const [name, spec] of Object.entries(DOCUMENTS)) {
    const doc = pin.documents[name];
    const tagCommit = await resolveTag(pin.repository, doc.tag);
    if (!tagCommit) problems.push(`tag ${doc.tag} does not exist in ${pin.repository}`);
    else if (tagCommit !== doc.commit) problems.push(`tag ${doc.tag} points to ${tagCommit}, the pin names ${doc.commit}`);
    for (const f of spec.files) {
      const got = sha256(await fetchFile(pin.repository, doc.commit, f));
      if (got !== doc.files[f]) problems.push(`${f} at ${doc.commit.slice(0, 12)} has SHA-256 ${got}, the pin names ${doc.files[f]}`);
    }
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

export async function buildDocumentPin(repository, tag, { resolveTag, fetchFile }) {
  const name = documentForTag(tag);
  if (!name) throw new Error(`tag ${tag} names no pinned document; tags look like ${Object.values(DOCUMENTS).map((d) => d.tagShape).join(', ')}`);
  const commit = await resolveTag(repository, tag);
  if (!commit) throw new Error(`tag ${tag} does not exist in ${repository}`);
  const files = {};
  for (const f of DOCUMENTS[name].files) files[f] = sha256(await fetchFile(repository, commit, f));
  return { name, entry: { tag, commit, files } };
}

export async function updatePin(pin, tags, io) {
  const documents = { ...(pin.documents ?? {}) };
  for (const tag of tags) {
    const { name, entry } = await buildDocumentPin(pin.repository, tag, io);
    documents[name] = entry;
  }
  return { repository: pin.repository, documents };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const io = { resolveTag: gitResolveTag, fetchFile: httpFetchFile };
  const pin = JSON.parse(readFileSync(PIN_PATH, 'utf8'));
  const i = process.argv.indexOf('--update');
  if (i >= 0) {
    const tags = process.argv.slice(i + 1);
    if (!tags.length) { console.error(`usage: ${UPDATE}`); process.exit(2); }
    const next = await updatePin(pin, tags, io);
    writeFileSync(PIN_PATH, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`Protocol pin: spec/protocol.pin.json now names ${tags.join(', ')} in ${next.repository}.`);
  } else {
    const problems = await checkPin(pin, io);
    if (problems.length) {
      console.error(`Protocol pin: fail: ${problems.join('; ')}. To pin a published tag, run: ${UPDATE}`);
      process.exit(1);
    }
    const docs = Object.values(pin.documents);
    console.log(`Protocol pin: pass: ${pin.repository} ${docs.map((d) => `${d.tag} at ${d.commit.slice(0, 12)}`).join(', ')}; ${docs.reduce((n, d) => n + Object.keys(d.files).length, 0)} files match their SHA-256.`);
  }
}
