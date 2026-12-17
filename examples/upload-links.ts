import { createHash, createHmac } from 'node:crypto';
import { FILES_LIMITS } from '@holdback/judgment';
import { plain } from '@holdback/testkit';
import { command } from './entry.ts';
import { runsHere, Stop, textOf } from './files-kit.ts';
import { helpAsked } from './help.ts';

const usageOf = (me: string) =>
  [
    "upload-links: for the owner of an S3 or R2 bucket. It makes one upload link for each piece a seller names, and the seller gets no key to the bucket.",
    `usage: ${me} <pieces.txt> <https address of the deal's folder in the bucket> [--hours <1 to 168>] [--region <name>] > links.txt`,
    '  HOLDBACK_STORE_KEY_ID and HOLDBACK_STORE_SECRET come from the environment. It makes the links on this machine and calls no one.',
    '  A link can upload one name, and cannot read, list or delete. Lock the bucket first: without a lock, a link can also replace what it uploaded.',
    '  --hours is 24 and --region is auto (R2) unless you set them.',
    `example: ${me} pieces.txt https://ACCOUNT.r2.cloudflarestorage.com/BUCKET/deal-42/ > links.txt`,
  ].join('\n');

export interface Signer {
  keyId: string;
  secret: string;
  region: string;
  at: Date;
  expiresSec: number;
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const mac = (key: string | Buffer, text: string) => createHmac('sha256', key).update(text).digest();
const strict = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function presign(method: 'GET' | 'PUT', address: string, headers: Record<string, string>, s: Signer): string {
  const url = new URL(address);
  const stamp = s.at.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const scope = `${stamp.slice(0, 8)}/${s.region}/s3/aws4_request`;
  const signed = Object.entries({ ...headers, host: url.host }).sort(([a], [b]) => (a < b ? -1 : 1));
  const names = signed.map(([name]) => name).join(';');
  const query = Object.entries({ 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${s.keyId}/${scope}`, 'X-Amz-Date': stamp, 'X-Amz-Expires': String(s.expiresSec), 'X-Amz-SignedHeaders': names })
    .map(([k, v]) => `${k}=${strict(v)}`)
    .join('&');
  const request = [method, url.pathname, query, ...signed.map(([k, v]) => `${k}:${v}`), '', names, 'UNSIGNED-PAYLOAD'].join('\n');
  const key = [stamp.slice(0, 8), s.region, 's3', 'aws4_request'].reduce<string | Buffer>(mac, `AWS4${s.secret}`);
  return `${url.origin}${url.pathname}?${query}&X-Amz-Signature=${mac(key, ['AWS4-HMAC-SHA256', stamp, scope, hash(request)].join('\n')).toString('hex')}`;
}

export function linksFor(names: string, folder: string, s: Signer): string[] {
  const pieces = names.split(/\r?\n/).filter(Boolean);
  if (pieces.length === 0 || pieces.length > FILES_LIMITS.maxPieces || new Set(pieces).size !== pieces.length || !pieces.every((p) => /^[0-9a-f]{64}$/.test(p))) throw new Stop(`the names file must hold 1 to ${FILES_LIMITS.maxPieces} different piece names, one per line, each 64 lowercase hex digits`);
  if (!/^https:\/\/[a-z0-9.-]+(:\d+)?\/([A-Za-z0-9_~-][A-Za-z0-9._~-]*\/)+$/.test(folder)) throw new Stop('the folder address must be https, name the bucket or a folder, and end in "/", with no query');
  return pieces.map((hex) => presign('PUT', `${folder}${hex}`, { 'x-amz-checksum-sha256': Buffer.from(hex, 'hex').toString('base64') }, s));
}

export function signerIn(env: Record<string, string | undefined>, hours = '24', region = 'auto'): Signer {
  if (!/^[1-9]\d{0,2}$/.test(hours) || Number(hours) > 168 || !/^[a-z0-9-]+$/.test(region)) throw new Stop('--hours is a whole number from 1 to 168, and --region is a region name');
  const [keyId, secret] = [env['HOLDBACK_STORE_KEY_ID'], env['HOLDBACK_STORE_SECRET']];
  if (!keyId || !secret) throw new Stop("set HOLDBACK_STORE_KEY_ID and HOLDBACK_STORE_SECRET in the environment: the bucket's own access key, which its owner makes at the storage provider");
  return { keyId, secret, region, at: new Date(), expiresSec: Number(hours) * 3600 };
}

export function main(argv: readonly string[], env: Record<string, string | undefined> = process.env): number {
  const me = command('upload-links', import.meta.url);
  const asked = helpAsked(argv);
  const args = [...argv];
  const option = (name: string, otherwise: string) => {
    const at = args.indexOf(name);
    return at < 0 ? otherwise : (args.splice(at, 2)[1] ?? '');
  };
  const hours = option('--hours', '24');
  const region = option('--region', 'auto');
  if (asked !== null || args.length !== 2 || args.some((a) => a.startsWith('--'))) {
    (asked === 0 ? console.log : console.error)(usageOf(me));
    return asked ?? 2;
  }
  try {
    const signer = signerIn(env, hours, region);
    console.log(linksFor(textOf(args[0]!), args[1]!, signer).join('\n'));
    return 0;
  } catch (e) {
    console.error(`${me}: ${e instanceof Stop ? e.message : `could not run (${plain(e instanceof Error ? e.name : 'error')})`}`);
    return 2;
  }
}

if (runsHere(import.meta.url)) process.exitCode = main(process.argv.slice(2));
