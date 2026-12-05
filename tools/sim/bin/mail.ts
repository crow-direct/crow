import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { formatMail, receiveWaiting, saveBodyTo, send } from '../mail.ts';
import { RUNS_DIR, validRunId } from '../world.ts';

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const [cmd, runId = ''] = args;
const usage = () => {
  console.error('usage: mail.ts send <run-id> <from> <to> <file> [--subject "<text>"] | mail.ts read <run-id> <me> [--wait <seconds>] [--out <file>]');
  process.exit(2);
};
if (!validRunId(runId)) usage();
const root = join(RUNS_DIR, runId, 'mailbox');
try {
  if (cmd === 'send') {
    const [, , from, to, file] = args;
    if (!from || !to || !file || !validRunId(from) || !validRunId(to)) usage();
    const name = send(root, { from: from!, to: to!, subject: opt('subject') ?? '', body: readFileSync(file!, 'utf8') });
    console.log(`sent ${name} to ${to}`);
  } else if (cmd === 'read') {
    const me = args[2];
    if (!me || !validRunId(me)) usage();
    const wait = Number(opt('wait') ?? '0');
    if (!Number.isInteger(wait) || wait < 0 || wait > 600) usage();
    const rawOut = opt('out');
    if (args.includes('--out') && (!rawOut || rawOut.startsWith('--'))) usage();
    const out = rawOut === undefined ? undefined : resolve(rawOut);
    const m = await receiveWaiting(root, me!, wait, out === undefined ? undefined : saveBodyTo(out));
    if (m) console.log(formatMail(m, out));
    else console.log('no unread mail');
  } else usage();
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
