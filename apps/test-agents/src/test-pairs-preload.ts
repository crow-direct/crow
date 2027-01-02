import { existsSync, writeFileSync } from 'node:fs';

const at = process.env['PAIR_AT'] ? new RegExp(process.env['PAIR_AT']) : null;
const when = process.env['PAIR_WHEN'] ?? 'before';
const held = process.env['PAIR_HELD'];
const go = process.env['PAIR_GO'];
let step: 'waiting' | 'armed' | 'done' = 'waiting';

const hold = async (): Promise<void> => {
  step = 'done';
  if (held) writeFileSync(held, '');
  for (const end = Date.now() + 300_000; go && !existsSync(go) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
};

const real = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (step === 'armed') await hold();
  const hit = at !== null && step === 'waiting' && at.test(`${method} ${url.pathname}`);
  if (hit && when === 'before') await hold();
  const res = await real(input, init);
  if (hit && when === 'answered' && step === 'waiting') await hold();
  if (hit && when === 'next' && step === 'waiting') step = 'armed';
  return res;
}) as typeof fetch;
