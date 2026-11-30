const MAX = 800;
const DEPTH = 6;

const origin = (url: string): string => {
  try {
    return `${new URL(url).origin}/…`;
  } catch {
    return '<url>';
  }
};

const scrub = (s: string): string =>
  s
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>)\]]+/g, origin)
    .replace(/0x[0-9a-fA-F]{9,}/g, '0x…')
    .replace(/[A-Za-z0-9+_=-]{32,}/g, '…')
    .replace(/\s+/g, ' ')
    .trim();

const LINE_MAX = 600;

const firstLine = (s: unknown): string => (typeof s === 'string' ? (s.slice(0, LINE_MAX * 4).split('\n').find((l) => l.trim()) ?? '').slice(0, LINE_MAX) : '');

function one(e: object): string {
  const o = e as { name?: unknown; message?: unknown; shortMessage?: unknown; details?: unknown; status?: unknown; code?: unknown };
  const message = firstLine(o.shortMessage) || firstLine(o.message);
  const details = firstLine(o.details);
  const facts = [details && details !== message ? details : '', typeof o.status === 'number' ? `HTTP ${o.status}` : '', typeof o.code === 'number' ? `code ${o.code}` : ''].filter(Boolean);
  return scrub(`${typeof o.name === 'string' ? o.name : 'Error'}: ${message}${facts.length ? ` (${facts.join(', ')})` : ''}`);
}

function frame(e: object): string {
  const o = e as { stack?: unknown; shortMessage?: unknown; message?: unknown };
  if (o.shortMessage !== undefined || typeof o.stack !== 'string') return '';
  const message = typeof o.message === 'string' ? o.message : '';
  const after = message ? o.stack.indexOf(message) : -1;
  const frames = after < 0 ? o.stack : o.stack.slice(after + message.length);
  const at = frames
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('at ') && l.length <= LINE_MAX && /:\d+:\d+\)?$/.test(l));
  return at ? ` ${scrub(shortPath(at))}` : '';
}

function shortPath(at: string): string {
  const bracket = at.indexOf(' (');
  const from = bracket >= 0 ? bracket + 2 : at.startsWith('at async ') ? 'at async '.length : 'at '.length;
  const parts = at.slice(from).split('/');
  return parts.length > 2 ? `${at.slice(0, from)}${parts.slice(-2).join('/')}` : at;
}

export function describeCause(e: unknown): string {
  const lines: string[] = [];
  const seen = new Set<unknown>();
  for (let x: unknown = e; x !== undefined && x !== null && !seen.has(x) && lines.length < DEPTH; x = (x as { cause?: unknown }).cause) {
    seen.add(x);
    if (typeof x !== 'object') {
      lines.push(scrub(String(x)));
      break;
    }
    lines.push(`${one(x)}${lines.length === 0 ? frame(x) : ''}`);
  }
  const out = lines.join(' <- ');
  return out.length > MAX ? `${out.slice(0, MAX)}…` : out;
}
