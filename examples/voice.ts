import { wordsIn } from './answers.ts';

const OWN = new Set(['Error', 'Advice', 'AnswerRefused', 'Failed', 'FaucetLimited', 'FilesNotAdded', 'LockHeld', 'MappingError', 'NoAnswer', 'QuoteBusy', 'QuoteFailed', 'QuoteRefused', 'Refusal', 'Refused', 'ReportNotConverted', 'RevocationUnreadable', 'SaltNotAdded', 'Stop', 'Unavailable', 'UsageError', 'Waits', 'WrongCall', 'WrongScope', 'WrongWorkspace']);
const nameOf = (e: unknown): string => String((e as { constructor?: { name?: unknown } } | null)?.constructor?.name ?? '').replace(/\$\d+$/, '');

export const isOwn = (e: unknown): e is Error => e instanceof Error && OWN.has(nameOf(e));

export function told(e: unknown): string {
  if (isOwn(e)) return e.message;
  const code = (e as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (e instanceof TypeError && e.message === 'fetch failed') return `no answer${typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code) ? ` (${code})` : ''}`;
  const name = nameOf(e);
  return `an unexpected fault in this tool${/^[A-Za-z]{1,40}$/.test(name) ? ` (${name})` : ''}; nothing more was sent`;
}

const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]|[\u{e0000}-\u{e007f}]/gu;
export const visible = (text: string): string => text.replace(UNSEEN, (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''));

let installed = false;
export function oneVoice(program: string): void {
  if (installed) return;
  installed = true;
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    stream.write = ((chunk: unknown, ...rest: unknown[]) => write(typeof chunk === 'string' ? visible(chunk) : chunk instanceof Uint8Array ? visible(Buffer.from(chunk).toString('utf8')) : chunk, ...rest)) as typeof stream.write;
  }
  const stop = (e: unknown) => {
    const words = wordsIn(e);
    process.stderr.write(`${words ? `${words}\n` : ''}${program}: ${told(e)}\n`, () => process.exit(1));
  };
  process.on('uncaughtException', stop);
  process.on('unhandledRejection', stop);
}
