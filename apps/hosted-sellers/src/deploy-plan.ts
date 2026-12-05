import { checkBundle, type HostedBundle, type HostedSeller } from './bundle.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const ZONE = 'crow.direct';
export const OPERATORS = 'https://api.crow.direct,https://api2.crow.direct';
export const WRANGLER = ['exec', 'wrangler'];
export const MAX_DELAY_SEC = 300;
export const CHECK_TIMEOUT_MS = (MAX_DELAY_SEC + 120) * 1000;
const GUARD_TRIES = 3;
export const POLL_MS = 5_000;

export const workerName = (slug: string) => `crow-seller-${slug}`;
export const sellerUrl = (slug: string) => `https://${ZONE}/agents/${slug}`;
const plainLine = (text: unknown) => String(text).replace(/[^A-Za-z0-9 .,:;'()/_-]+/g, ' ').replace(/ +/g, ' ').trim().slice(0, 200);

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function readSellerFolder(read: (name: string) => string | undefined): HostedBundle {
  const json = (name: string): J => {
    const text = read(name);
    if (text === undefined) throw new Error(`the seller's folder has no ${name}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${name} in the seller's folder is not JSON`);
    }
  };
  const hosted = json('hosted.json');
  const config = json('adapter.json');
  const files: Record<string, string> = {};
  for (const field of ['template', 'reportMapping']) {
    const name = config?.[field];
    if (name === undefined) continue;
    if (typeof name !== 'string' || !FILE_NAME.test(name)) throw new Error(`adapter.json: ${field} must name one file in the seller's folder, with no path`);
    const text = read(name);
    if (text === undefined) throw new Error(`adapter.json: ${field} names ${name}, and the seller's folder has no such file`);
    files[name] = text;
  }
  return { slug: hosted?.slug, card: hosted?.card, config, files };
}

export function wranglerConfig(s: HostedSeller, o: { main: string; bundlePath: string; commit: string }): Record<string, unknown> {
  return {
    name: workerName(s.slug),
    main: o.main,
    compatibility_date: '2025-09-15',
    compatibility_flags: ['nodejs_compat', 'nodejs_compat_do_not_populate_process_env', 'disallow_importable_env'],
    workers_dev: false,
    preview_urls: false,
    routes: [
      { pattern: `${ZONE}/agents/${s.slug}`, zone_name: ZONE },
      { pattern: `${ZONE}/agents/${s.slug}/*`, zone_name: ZONE },
    ],
    alias: { 'crow-hosted-seller-bundle': o.bundlePath },
    vars: { OPERATOR_URLS: OPERATORS, SELLER_URL: sellerUrl(s.slug), ...(/^[0-9a-f]{40}$/.test(o.commit) ? { BUILD_COMMIT: o.commit } : {}) },
    durable_objects: {
      bindings: [{ name: 'SELLER', class_name: 'HostedSeller' }],
      code_update_strategy: { mode: 'deferred', max_delay: MAX_DELAY_SEC },
    },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['HostedSeller'] }],
    observability: { enabled: true, logs: { invocation_logs: false } },
  };
}

export function workspaceRefusal(s: HostedSeller, flag: string | undefined): string | null {
  const pinned: unknown = (s.config.sellerApi as J)?.workspace?.id;
  if (flag === undefined) return 'name the account the jobs run in: --workspace <id>, or --workspace none for an API with no accounts';
  if (flag === 'none') return pinned === undefined ? null : 'the configuration pins an account (sellerApi.workspace), and --workspace says none: check the folder';
  if (pinned === undefined) return 'the configuration pins no account (sellerApi.workspace), and --workspace names one: add it to adapter.json';
  return pinned === flag ? null : 'the configuration pins another account than --workspace names: nothing was deployed';
}

function parsed(answer: { status: number; body: string }): J | undefined {
  try {
    const v = JSON.parse(answer.body);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

export function dealGuard(answer: { status: number; body: string }, slug: string): { go: true; note: string } | { go: false; why: string } {
  const h = parsed(answer);
  if (!h || h.seller !== slug) return { go: false, why: answer.status === 0 ? 'the live seller does not answer, so the deal guard cannot read its deals' : `the live seller's /health answered ${answer.status} without this seller's JSON, so the deal guard cannot read its deals` };
  if (answer.status === 200 && h.status === 'operational') {
    const starting = Number(h.stages?.starting ?? 0);
    if (starting > 0) return { go: false, why: `${starting} deal${starting === 1 ? ' is' : 's are'} at starting: a deploy now could lose a start's answer. Wait a minute and run the deploy again.` };
    return { go: true, note: `the live seller reads operational with ${Number(h.open ?? 0)} open deals, none at starting` };
  }
  return { go: true, note: `the live seller reads ${plainLine(h.status)}: it runs no start now` };
}

export function healthAfter(answer: { status: number; body: string }, o: { sha256: string; slug: string; first: boolean }): { verdict: 'pass' } | { verdict: 'wait' | 'fail'; why: string } {
  const h = parsed(answer);
  if (!h) return { verdict: 'wait', why: answer.status === 0 ? 'no answer' : `HTTP ${answer.status}, and the body is not JSON` };
  if (h.seller !== o.slug || h.configSha256 !== o.sha256) return { verdict: 'wait', why: `the seller does not serve this bundle yet (configSha256 ${plainLine(h.configSha256 ?? 'none').slice(0, 12)})` };
  if (o.first) return { verdict: 'pass' };
  if (h.status === 'operational') return { verdict: 'pass' };
  return { verdict: 'wait', why: `the seller reads ${plainLine(h.status)}${h.reason ? `: ${plainLine(h.reason)}` : ''}` };
}

export function secretPlan(s: HostedSeller): { signing: 'HOLDBACK_KEY'; apiVar: string | undefined; generated: Array<{ name: string; file: string }> } {
  const c = s.config as J;
  const apiVar: string | undefined = c.sellerApi?.auth?.env;
  const generated: Array<{ name: string; file: string }> = [];
  if (c.quoteAuth?.env) generated.push({ name: c.quoteAuth.env, file: `${s.slug}.quote.credential` });
  if (c.redelivery?.readyAuth?.env) generated.push({ name: c.redelivery.readyAuth.env, file: `${s.slug}.ready.credential` });
  if (c.alerts?.secretEnv) generated.push({ name: c.alerts.secretEnv, file: `${s.slug}.alert.secret` });
  return { signing: 'HOLDBACK_KEY', apiVar, generated };
}

export { checkBundle };

export interface Shell {
  (cmd: string, args: string[], o?: { show?: boolean; env?: Record<string, string>; timeoutMs?: number; input?: string }): Promise<{ code: number | null; stdout: string; out: string }>;
}

export interface DeployEffects {
  args: string[];
  readSeller(folder: string, name: string): string | undefined;
  writeGenerated(bundle: HostedBundle, config: (bundlePath: string) => Record<string, unknown>): { bundlePath: string; configPath: string };
  main: string;
  sh: Shell;
  checkout(command: string): Promise<{ refused: string | null; commit: string; branch: string }>;
  liveVersion(name: string): Promise<string | null>;
  rollback(name: string, version: string, message: string): Promise<boolean>;
  recordLine(o: { title: string; startedAt: Date; commit: string; branch?: string; failure: string | null; workers: Array<{ name: string; version?: string | null; before?: string | null; rolledBack?: boolean }> }): string;
  probe(url: string, timeoutMs: number): Promise<{ status: number; body: string }>;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
  error(line: string): void;
}

const COMMAND = 'node apps/hosted-sellers/scripts/deploy.ts';

function options(args: string[], valued: string[], bare: string[]): { values: Record<string, string>; flags: Set<string>; refused: string | null } {
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (valued.includes(a) && args[i + 1] !== undefined && !args[i + 1]!.startsWith('--')) values[a] = args[++i]!;
    else if (bare.includes(a)) flags.add(a);
    else return { values, flags, refused: `Refused: ${a.slice(0, 40)} is not an option here (it takes ${[...valued.map((v) => `${v} <value>`), ...bare].join(', ')})` };
  }
  return { values, flags, refused: null };
}

export async function deploySeller(fx: DeployEffects): Promise<number> {
  const { values, flags, refused: bad } = options(fx.args, ['--seller', '--workspace'], ['--first', '--dry-run', '--check-only']);
  if (bad) return fx.error(bad), 2;
  const folder = values['--seller'];
  if (!folder) return fx.error('Refused: name the seller\'s private folder: --seller <folder>'), 2;
  let bundle: HostedBundle;
  let s: HostedSeller;
  try {
    bundle = readSellerFolder((name) => fx.readSeller(folder, name));
    s = checkBundle(bundle);
  } catch (e) {
    return fx.error(`Refused: ${(e as Error).message}`), 2;
  }
  const ws = workspaceRefusal(s, values['--workspace']);
  if (ws) return fx.error(`Refused: ${ws}`), 2;
  const name = workerName(s.slug);
  const base = sellerUrl(s.slug);
  fx.log(`Seller ${s.slug}: Worker ${name} at ${base}, bundle SHA-256 ${s.configSha256}.`);
  if (flags.has('--dry-run')) {
    const gen = fx.writeGenerated(bundle, (bundlePath) => wranglerConfig(s, { main: fx.main, bundlePath, commit: '' }));
    const r = await fx.sh('pnpm', [...WRANGLER, 'deploy', '--dry-run', '--config', gen.configPath]);
    return r.code === 0 ? 0 : (r.code ?? 1);
  }
  const first = flags.has('--first');
  const startedAt = new Date(fx.now());
  let before: string | null = null;
  let version: string | null = null;
  let uploaded = false;
  let failure: string | null = null;
  let rolledBack: boolean | undefined;
  let commit = '';
  let branch = '';
  const fail = (why: string): never => {
    throw new Error(why);
  };
  try {
    if (!flags.has('--check-only')) {
      const c = await fx.checkout(COMMAND);
      if (c.refused) return fx.error(c.refused), 2;
      commit = c.commit;
      branch = c.branch;
      before = await fx.liveVersion(name);
      if (first && before !== null) return fx.error(`Refused: ${name} already serves \`${before}\`; run the deploy without --first`), 2;
      if (!first && before === null) return fx.error(`Refused: wrangler reads no live version of ${name}. If it was never deployed, run the deploy with --first; otherwise log wrangler in and try again`), 2;
      if (first) {
        const h = parsed(await fx.probe(`${base}/health`, 10_000));
        if (h?.seller === s.slug) return fx.error(`Refused: ${base} already answers for this seller; run the deploy without --first`), 2;
      } else {
        let guard = dealGuard({ status: 0, body: '' }, s.slug);
        for (let i = 0; i < GUARD_TRIES; i++) {
          if (i > 0) await fx.sleep(POLL_MS);
          guard = dealGuard(await fx.probe(`${base}/health`, 10_000), s.slug);
          if (guard.go || !/cannot read its deals/.test(guard.why)) break;
        }
        if (!guard.go) return fx.error(`Refused: ${guard.why}. Nothing was uploaded`), 2;
        fx.log(`The deal guard: ${guard.note}.`);
      }
      const gen = fx.writeGenerated(bundle, (bundlePath) => wranglerConfig(s, { main: fx.main, bundlePath, commit }));
      fx.log(before ? `${name} serves \`${before}\` now: the rollback target. Uploading.` : `${name} has never been deployed. Uploading its first version.`);
      uploaded = true;
      const r = await fx.sh('pnpm', [...WRANGLER, 'deploy', '--config', gen.configPath]);
      version = /Current Version ID:\s*([0-9a-f-]{36})/.exec(r.out)?.[1] ?? null;
      if (r.code !== 0 || !version) fail(`${name}'s upload was refused`);
      fx.log(`Uploaded \`${version}\`. Reading ${base}/health every ${POLL_MS / 1000} s, for at most ${CHECK_TIMEOUT_MS / 1000} s.`);
    }
    const deadline = fx.now() + CHECK_TIMEOUT_MS;
    for (;;) {
      let pending: string;
      const health = healthAfter(await fx.probe(`${base}/health`, 10_000), { sha256: s.configSha256, slug: s.slug, first });
      if (health.verdict === 'pass') {
        if (first) break;
        const card = await fx.probe(`${base}/agent.json`, 10_000);
        const c = parsed(card);
        if (card.status === 200 && c?.type === 'crow-agent' && c?.offers?.[0]?.pricing?.quote === `${base}/quote`) break;
        pending = `${base}/agent.json did not answer with this seller's card (last answer: HTTP ${card.status})`;
      } else {
        if (health.verdict === 'fail') fail(health.why);
        pending = `${base}/health did not pass within ${CHECK_TIMEOUT_MS / 1000} s (last answer: ${health.why})`;
      }
      if (fx.now() + POLL_MS > deadline) fail(pending);
      await fx.sleep(POLL_MS);
    }
    fx.log(first ? `The seller answers for this bundle. It has no secrets yet: run apps/hosted-sellers/scripts/secrets.ts next.` : 'The seller reads operational for this bundle and serves its card.');
  } catch (e) {
    failure = (e as Error).message;
    fx.error(`FAIL: ${failure}`);
    if (uploaded && before !== null) {
      const now = await fx.liveVersion(name);
      if (now !== before) {
        rolledBack = await fx.rollback(name, before, 'apps/hosted-sellers/scripts/deploy.ts failed a check');
        if (!rolledBack) fx.error(`ROLLBACK FAILED for ${name}: roll back to ${before} with wrangler`);
      }
    }
  }
  if (!flags.has('--check-only')) fx.log(`\nThe record line for the deploy records (crow-ops-private control/deploy-records.md):\n\n${fx.recordLine({ title: `Hosted seller ${s.slug} deploy`, startedAt, commit, branch, failure, workers: [{ name, version, before, ...(rolledBack === undefined ? {} : { rolledBack }) }] })}\n`);
  return failure ? 1 : 0;
}

export interface SecretsEffects {
  args: string[];
  probe(url: string, timeoutMs: number): Promise<{ status: number; body: string }>;
  fileExists(dir: string, name: string): boolean;
  readSeller(folder: string, name: string): string | undefined;
  stdin(): Promise<string>;
  privateDir(dir: string): { ok: true } | { ok: false; why: string };
  writeSecretFile(dir: string, name: string, text: string): void;
  newSigningKey(): { key: string; address: string };
  newCredential(): string;
  sh: Shell;
  log(line: string): void;
  error(line: string): void;
}

export async function setSecrets(fx: SecretsEffects): Promise<number> {
  const { values, flags, refused: bad } = options(fx.args, ['--seller', '--credentials-out'], ['--replace']);
  if (bad) return fx.error(bad), 2;
  const folder = values['--seller'];
  const out = values['--credentials-out'];
  if (!folder || !out) return fx.error('Refused: name the seller\'s private folder and where the credentials go: --seller <folder> --credentials-out <private directory>'), 2;
  let s: HostedSeller;
  try {
    s = checkBundle(readSellerFolder((name) => fx.readSeller(folder, name)));
  } catch (e) {
    return fx.error(`Refused: ${(e as Error).message}`), 2;
  }
  const where = fx.privateDir(out);
  if (!where.ok) return fx.error(`Refused: ${where.why}`), 2;
  const name = workerName(s.slug);
  const plan = secretPlan(s);
  const wanted = [plan.signing, ...(plan.apiVar ? [plan.apiVar] : []), ...plan.generated.map((g) => g.name)];
  const list = await fx.sh('pnpm', [...WRANGLER, 'secret', 'list', '--name', name, '--format', 'json'], { show: false });
  if (list.code !== 0) return fx.error(`wrangler secret list failed (exit ${list.code}): log wrangler in, and deploy ${name} once with --first`), 1;
  let have: string[];
  try {
    have = (JSON.parse(list.stdout.slice(list.stdout.indexOf('['))) as Array<{ name: string }>).map((x) => x.name);
  } catch {
    return fx.error('wrangler secret list did not answer JSON'), 1;
  }
  const present = wanted.filter((w) => have.includes(w));
  if (present.length && !flags.has('--replace')) return fx.error(`Refused: ${name} already has ${present.join(', ')}. A new signing key gives the seller a new address, and open deals keep the old one: pass --replace only when no deal is open`), 2;
  if (present.length) {
    const h = parsed(await fx.probe(`${sellerUrl(s.slug)}/health`, 10_000));
    const open = h?.status === 'operational' ? Number(h.open ?? 0) : undefined;
    if (open !== undefined && open > 0) return fx.error(`Refused: the live seller has ${open} open deal${open === 1 ? '' : 's'}; a new signing key would leave ${open === 1 ? 'it' : 'them'} unable to deliver. Replace the secrets once none is open`), 2;
    if (open === undefined) fx.log('The live seller does not read operational, so its open deals cannot be counted: replacing the secrets anyway, as --replace asks.');
  }
  const clash = plan.generated.find((g) => fx.fileExists(out, g.file));
  if (clash) return fx.error(`Refused: ${out}/${clash.file} already exists; move the old credential files away first. Nothing was set`), 2;
  let apiKey: string | undefined;
  if (plan.apiVar) {
    apiKey = (await fx.stdin()).replace(/\r?\n$/, '');
    if (!apiKey || /[\0-\x1f\x7f]/.test(apiKey)) return fx.error(`Refused: standard input holds no API key for ${plan.apiVar}, or one with a control character. Nothing was set`), 2;
  }
  const signing = fx.newSigningKey();
  const generated = plan.generated.map((g) => ({ ...g, value: fx.newCredential() }));
  const secrets: Record<string, string> = { [plan.signing]: signing.key, ...(plan.apiVar ? { [plan.apiVar]: apiKey! } : {}), ...Object.fromEntries(generated.map((g) => [g.name, g.value])) };
  for (const g of generated) fx.writeSecretFile(out, g.file, `${g.value}\n`);
  const r = await fx.sh('pnpm', [...WRANGLER, 'secret', 'bulk', '--name', name], { input: JSON.stringify(secrets) });
  if (r.code !== 0) return fx.error(`wrangler secret bulk exited with ${r.code}: nothing was set. The credential files in ${out} are not in use; delete them`), 1;
  fx.log(`Set ${Object.keys(secrets).join(', ')} on ${name}.`);
  fx.log(`The seller signs as ${signing.address}; its payout address is the configuration's (payoutAddress).`);
  for (const g of generated) fx.log(`${g.name}: written to ${out}/${g.file} (mode 0600).`);
  return 0;
}
