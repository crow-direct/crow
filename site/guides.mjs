import { readdirSync, readFileSync } from 'node:fs';

const here = (p) => new URL(p, import.meta.url);

// 5000 until T-655 (R17 item 2) added the certified set's second origin and the empty environment, about 60 tokens.
export const FIRST_DEAL_BUDGET = {
  tokens: 5100,
  model: 'claude-opus-5-5',
  keyEnv: 'HOLDBACK_AGENT_ANTHROPIC_API_KEY',
  paths: { buyer: ['llms.txt', 'buy.txt'], seller: ['llms.txt', 'sell.txt'] },
};

// 9450 until T-655 (R17 item 2) added the certified set's second origin to llms.txt, about 55 tokens.
export const HTTP_BUYER_BUDGET = {
  tokens: 9520,
  target: 8700,
  path: ['llms.txt', 'ref/http.txt', 'ref/signing.txt', 'ref/http-buyer.txt'],
};

export function measureHttpBuyer(published) {
  const text = HTTP_BUYER_BUDGET.path.map((p) => published.get(p) ?? '').join('\n');
  return { files: HTTP_BUYER_BUDGET.path, bytes: Buffer.byteLength(text, 'utf8'), tokens: estimateTokens(text) };
}

export function referenceFiles(dir = here('./ref/')) {
  return readdirSync(dir).filter((f) => /^[a-z0-9-]+\.txt$/.test(f)).sort().map((f) => `ref/${f}`);
}

export function guideFiles() {
  return ['llms.txt', 'buy.txt', 'sell.txt', 'setup.txt', 'vault.txt', ...referenceFiles()];
}

export const SETUP_MAX_BYTES = 10_000;

export const guideSource = (path) => readFileSync(here(`./${path}`), 'utf8');

export const estimateTokens = (text) => Math.ceil(Buffer.byteLength(text, 'utf8') / 4);

export async function countTokens(text, { key, model = FIRST_DEAL_BUDGET.model, fetch: f = fetch } = {}) {
  const res = await f('https://api.anthropic.com/v1/messages/count_tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: text }] }),
  });
  const body = await res.json().catch(() => null);
  if (res.status !== 200 || !Number.isInteger(body?.input_tokens)) throw new Error(`count_tokens answered ${res.status}${body?.error?.message ? `: ${body.error.message}` : ''}`);
  return body.input_tokens;
}

export async function measurePaths(published, { key = process.env[FIRST_DEAL_BUDGET.keyEnv], fetch: f } = {}) {
  const out = [];
  for (const [role, files] of Object.entries(FIRST_DEAL_BUDGET.paths)) {
    const text = files.map((p) => published.get(p)).join('\n');
    const bytes = Buffer.byteLength(text, 'utf8');
    const estimate = estimateTokens(text);
    const counted = key ? await countTokens(text, { key, ...(f ? { fetch: f } : {}) }) : null;
    out.push({ role, files, bytes, estimate, counted, tokens: counted ?? estimate, method: key ? `count_tokens for ${FIRST_DEAL_BUDGET.model}` : 'estimate, bytes divided by four: no key set' });
  }
  return out;
}

const prose = (text) => text.replace(/```[\s\S]*?```/g, '');

export function duplicateSentences(guides) {
  const where = new Map();
  for (const [file, text] of guides) {
    for (const line of prose(text).split('\n')) {
      const body = line.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').replace(/\*\*/g, '').trim();
      for (const s of body.split(/(?<=[.!?:])\s+(?=[A-Z`"(])/)) {
        const words = s.replace(/`[^`]*`/g, ' ').split(/\s+/).filter((w) => /[a-z]/i.test(w));
        if (words.length < 6) continue;
        const key = s.toLowerCase().replace(/\s+/g, ' ').trim();
        if (!where.has(key)) where.set(key, new Set());
        where.get(key).add(file);
      }
    }
  }
  return [...where].filter(([, files]) => files.size > 1).map(([sentence, files]) => ({ sentence, files: [...files].sort() }));
}

export function apiRoutes(apiMd) {
  const norm = (m, p) => `${m} ${p.split('?')[0].replace(/\{[A-Za-z]+\}/g, '{x}')}`;
  const routes = new Set();
  for (const [, m, p] of apiMd.matchAll(/`(GET|POST|PUT|DELETE) (\/[^`\s]*)`/g)) routes.add(norm(m, p));
  for (const [, m, p] of apiMd.matchAll(/\| (GET|POST|PUT|DELETE) \| `(\/[^`\s]*)`/g)) routes.add(norm(m, p));
  return routes;
}

export function namedCalls(text) {
  const calls = new Set();
  const clean = (p) => p.split('?')[0].replace(/[.,;:)]+$/, '');
  for (const [, m, p] of text.matchAll(/\b(GET|POST) (\/(?:v1|\.well-known)[^\s`"'<]*(?:<[^>]+>[^\s`"'<]*)*)/g)) calls.add(`${m} ${clean(p)}`);
  for (const line of text.split('\n')) {
    const c = /curl\s+(?:-s\s+)?(?:(-X POST)\s+)?"?\$OP[12](\/[^\s"'`]+)/.exec(line);
    if (c) calls.add(`${c[1] || /\s-d\s|--data|content-type/.test(line) ? 'POST' : 'GET'} ${clean(c[2])}`);
  }
  return [...calls];
}

export function routeKnown(call, routes) {
  const [method, path] = call.split(' ');
  const segs = path.replace(/<[^>]+>/g, '{x}').replace(/0x[0-9a-f…]+/gi, '{x}').split('/');
  for (const r of routes) {
    const [rm, rp] = r.split(' ');
    const rs = rp.split('/');
    if (rm === method && rs.length === segs.length && rs.every((s, i) => s === '{x}' || s === segs[i] || segs[i] === '{x}')) return true;
  }
  return false;
}

export const namedReferences = (text) => [...new Set([...text.matchAll(/\bref\/([a-z0-9-]+\.txt)\b/g)].map((m) => `ref/${m[1]}`))];

export function citedSections(text) {
  const out = [];
  for (const [, file, title] of text.matchAll(/`(ref\/[a-z0-9-]+\.txt)`, "([^"]+)"/g)) out.push({ file, title });
  for (const [, title] of text.matchAll(/front door's "([^"]+)"/g)) out.push({ file: 'llms.txt', title });
  return out;
}

export const hasSection = (text, title) => text.split('\n').some((l) => l === `## ${title}` || l === `### ${title}` || l.startsWith(`## ${title}: `) || l.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').startsWith(`**${title}.**`) || l.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').startsWith(`**${title}**`));

export function nonAscii(text) {
  const out = [];
  text.split('\n').forEach((l, i) => { for (const ch of l) if (ch.codePointAt(0) > 127) out.push({ line: i + 1, char: `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}` }); });
  return out;
}
