import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Mail {
  from: string;
  to: string;
  at: string;
  subject: string;
  body: string;
}

let counter = 0;

export function send(mailRoot: string, m: Omit<Mail, 'at'>): string {
  const box = join(mailRoot, m.to);
  if (!existsSync(box)) throw new Error(`no mailbox for ${m.to}`);
  const at = new Date().toISOString();
  const name = `${at.replace(/[:.]/g, '-')}-${process.pid}-${counter++}-${m.from}.json`;
  writeFileSync(join(box, `.${name}`), JSON.stringify({ ...m, at }, null, 2));
  renameSync(join(box, `.${name}`), join(box, name));
  return name;
}

export function receive(mailRoot: string, me: string, beforeRead?: (m: Mail) => void): Mail | null {
  const box = join(mailRoot, me);
  if (!existsSync(box)) throw new Error(`no mailbox for ${me}`);
  const next = readdirSync(box)
    .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
    .sort()[0];
  if (!next) return null;
  const m = JSON.parse(readFileSync(join(box, next), 'utf8')) as Mail;
  beforeRead?.(m);
  mkdirSync(join(box, 'read'), { recursive: true });
  renameSync(join(box, next), join(box, 'read', next));
  return m;
}

export const saveBodyTo = (out: string) => (m: Mail) => writeFileSync(out, m.body);

export function formatMail(m: Mail, out?: string): string {
  if (out === undefined) return JSON.stringify(m, null, 2);
  const { body: _body, ...rest } = m; // eslint-disable-line @typescript-eslint/no-unused-vars
  return JSON.stringify({ ...rest, bodyFile: out }, null, 2);
}

export function readMessage(mailRoot: string, me: string, o: { out?: string }): string | null {
  const m = receive(mailRoot, me, o.out === undefined ? undefined : saveBodyTo(o.out));
  return m ? formatMail(m, o.out) : null;
}

export async function receiveWaiting(mailRoot: string, me: string, waitSec: number, beforeRead?: (m: Mail) => void): Promise<Mail | null> {
  const until = Date.now() + waitSec * 1000;
  for (;;) {
    const m = receive(mailRoot, me, beforeRead);
    if (m || Date.now() >= until) return m;
    await new Promise((r) => setTimeout(r, 500));
  }
}
