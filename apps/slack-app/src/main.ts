import { readFileSync } from 'node:fs';
import { Alerts } from './alerts.ts';
import { CrowSlackApp, type Config } from './app.ts';
import { spawnRunner } from './runner.ts';
import { commandTool, CrowSellerApp, httpTool, pollPending, stubSink, type SellerConfig, type SellerTool } from './seller.ts';
import { FeedbackWatch } from './feedbackwatch.ts';
import { SellerWatch, type WatchedSeller } from './sellerwatch.ts';
import { SlackApi } from './slack.ts';
import { runSocket } from './socket.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const ID = /^[UWB][A-Z0-9]{2,20}$/;
const NOTICES_MS = 5 * 60_000;
const DRAIN_MS = 5000;

export function readConfig(raw: J): Omit<Config, 'botUserId' | 'botId'> & { runner: string[]; alerts?: { channel: string; sellers?: WatchedSeller[]; vaults?: WatchedSeller[]; operator?: string }; ownerCommand?: string[]; seller?: Omit<SellerConfig, 'botUserId' | 'teamId'> & { command?: string[]; api?: { base: string; credentialEnv: string; optional?: boolean } } } {
  const bad = (why: string): never => { throw new Error(`config: ${why}`); };
  if (typeof raw?.teamId !== 'string' || !/^T[A-Z0-9]{2,20}$/.test(raw.teamId)) bad('teamId is a Slack workspace ID such as T0123ABCD');
  for (const k of ['channels', 'requesters', 'approvers']) if (!Array.isArray(raw[k]) || raw[k].some((x: J) => typeof x !== 'string')) bad(`${k} is a list of Slack IDs`);
  if (raw.channels.some((c: string) => !/^[CG][A-Z0-9]{2,20}$/.test(c))) bad('channels holds channel IDs such as C0123ABCD');
  if (raw.requesters.some((x: string) => !ID.test(x))) bad('requesters holds user IDs (U…, W…) or bot IDs (B…)');
  if (raw.approvers.some((x: string) => !/^[UW][A-Z0-9]{2,20}$/.test(x))) bad('approvers holds user IDs (U… or W…): an app can never approve');
  if (typeof raw.folder !== 'string' || !raw.folder) bad('folder is the runner\'s agent folder');
  if (!Array.isArray(raw.runner) || raw.runner.length === 0 || raw.runner.some((x: J) => typeof x !== 'string')) bad('runner is the command that starts procure.ts, as a list');
  const deliver = raw.deliver ?? 'file';
  if (deliver !== 'file' && deliver !== 'hash') bad('deliver is file or hash');
  const token = raw.token === undefined ? undefined : raw.token;
  if (token !== undefined && (typeof token?.symbol !== 'string' || !/^[A-Za-z0-9.]{1,12}$/.test(token.symbol) || !Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 30)) bad('token is {symbol, decimals}, such as {"symbol": "tUSDC", "decimals": 6}');
  const seller = raw.seller === undefined ? undefined : readSeller(raw.seller, bad);
  if (raw.alerts !== undefined && (typeof raw.alerts?.channel !== 'string' || !/^[CG][A-Z0-9]{2,20}$/.test(raw.alerts.channel))) bad('alerts.channel is a channel ID such as C0123ABCD');
  const watched = raw.alerts?.sellers;
  if (watched !== undefined && (!Array.isArray(watched) || watched.length > 20 || watched.some((w: J) => typeof w?.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(w.address) || (w.name !== undefined && (typeof w.name !== 'string' || w.name.length > 60))))) bad('alerts.sellers is a list of up to 20 {address, name}: the seller addresses whose deals the alerts follow at the operators');
  const vaults = raw.alerts?.vaults;
  if (vaults !== undefined && (!Array.isArray(vaults) || vaults.length > 20 || vaults.some((w: J) => typeof w?.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(w.address) || (w.name !== undefined && (typeof w.name !== 'string' || w.name.length > 60))))) bad('alerts.vaults is a list of up to 20 {address, name}: Crow\'s own vaults, whose buys from a watched seller post as Crow vault buys');
  if (raw.alerts?.operator !== undefined && (typeof raw.alerts.operator !== 'string' || !/^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/.test(raw.alerts.operator))) bad('alerts.operator is an operator\'s https origin such as https://api.crow.direct');
  const o = raw.owner;
  if (o !== undefined) {
    if (typeof o?.dir !== 'string' || !o.dir.startsWith('/')) bad('owner.dir is the owner signer\'s folder, as an absolute path');
    if (!Array.isArray(o.owners) || o.owners.length === 0 || o.owners.some((x: J) => typeof x !== 'string' || !/^[UW][A-Z0-9]{2,20}$/.test(x))) bad('owner.owners holds user IDs (U… or W…): an app can never be an owner');
    if (!Array.isArray(o.command) || o.command.length === 0 || o.command.some((x: J) => typeof x !== 'string')) bad('owner.command is the command that starts owner.ts, as a list');
  }
  return { teamId: raw.teamId, channels: raw.channels, requesters: raw.requesters, approvers: raw.approvers, folder: raw.folder, deliver, maxFileBytes: Number(raw.maxFileBytes ?? 50_000_000), runner: raw.runner, ...(raw.alerts !== undefined ? { alerts: { channel: raw.alerts.channel as string, ...(watched ? { sellers: watched.map((w: J) => ({ address: String(w.address), ...(w.name ? { name: String(w.name) } : {}) })) } : {}), ...(vaults ? { vaults: vaults.map((w: J) => ({ address: String(w.address), ...(w.name ? { name: String(w.name) } : {}) })) } : {}), ...(raw.alerts.operator ? { operator: String(raw.alerts.operator) } : {}) } } : {}), ...(o !== undefined ? { owner: { dir: o.dir, owners: o.owners }, ownerCommand: o.command } : {}), ...(token ? { token: { symbol: token.symbol, decimals: token.decimals } } : {}), ...(seller ? { seller } : {}) };
}

function readSeller(x: J, bad: (why: string) => never): Omit<SellerConfig, 'botUserId' | 'teamId'> & { command?: string[]; api?: { base: string; credentialEnv: string; optional?: boolean } } {
  if (typeof x?.channel !== 'string' || !/^[CG][A-Z0-9]{2,20}$/.test(x.channel)) bad('seller.channel is the sales channel ID');
  if (!Array.isArray(x.owners) || x.owners.length === 0 || x.owners.some((o: J) => typeof o !== 'string' || !/^[UW][A-Z0-9]{2,20}$/.test(o))) bad('seller.owners holds user IDs (U… or W…)');
  const decimals = x.decimals ?? 6;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30) bad('seller.decimals is the token\'s decimals');
  if (x.command !== undefined && (!Array.isArray(x.command) || x.command.length === 0 || x.command.some((c: J) => typeof c !== 'string'))) bad('seller.command is the command that starts the seller tool\'s listener, as a list');
  if (x.api !== undefined && (typeof x.api?.base !== 'string' || typeof x.api?.credentialEnv !== 'string' || !/^[A-Z][A-Z0-9_]{2,60}$/.test(x.api.credentialEnv))) bad('seller.api is {base, credentialEnv}: the seller tool\'s address and the variable that holds its credential');
  if (x.api?.optional !== undefined && typeof x.api.optional !== 'boolean') bad('seller.api.optional is true or false: true starts the app without the seller tool when its credential is missing');
  if (x.api !== undefined && x.command !== undefined) bad('seller takes api or command, not both');
  if (x.name !== undefined && (typeof x.name !== 'string' || !x.name || x.name.length > 60)) bad('seller.name is the seller\'s name in alerts, up to 60 characters');
  return { channel: x.channel, owners: x.owners, decimals, symbol: typeof x.symbol === 'string' ? x.symbol : 'tUSDC', ...(x.name ? { name: x.name } : {}), ...(x.command ? { command: x.command } : {}), ...(x.api ? { api: { base: x.api.base, credentialEnv: x.api.credentialEnv, ...(x.api.optional ? { optional: true } : {}) } } : {}) };
}

export async function main(o: { base?: string } = {}): Promise<void> {
  const botToken = process.env['SLACK_BOT_TOKEN'];
  const appToken = process.env['SLACK_APP_TOKEN'];
  if (!botToken?.startsWith('xoxb-') || !appToken?.startsWith('xapp-')) throw new Error('SLACK_BOT_TOKEN (xoxb-…) and SLACK_APP_TOKEN (xapp-…) must be set in the environment; nothing was started');
  const path = process.env['CROW_SLACK_CONFIG'];
  if (!path) throw new Error('CROW_SLACK_CONFIG names the config file');
  const cfg = readConfig(JSON.parse(readFileSync(path, 'utf8')));
  const api = new SlackApi({ botToken, appToken, ...(o.base ? { base: o.base } : {}) });
  const me = await api.authTest();
  if (me.teamId !== cfg.teamId) throw new Error(`the bot token belongs to workspace ${me.teamId}, not the config's ${cfg.teamId}`);
  const log = (l: string) => console.error(`${new Date().toISOString()} ${l}`);
  const alerts = cfg.alerts ? new Alerts(api, cfg.alerts.channel, log) : undefined;
  const app = new CrowSlackApp(api, spawnRunner(cfg.runner), { ...cfg, botUserId: me.userId, botId: me.botId }, { log, fetch, ...(cfg.ownerCommand ? { ownerRunner: spawnRunner(cfg.ownerCommand) } : {}), ...(alerts ? { alerts } : {}) });
  const stop = new AbortController();
  const noticesTick = () => void app.notices().catch((e) => log(`notices: could not read jobs a restart ended: ${(e as Error).message}`)).finally(() => { if (!stop.signal.aborted) setTimeout(noticesTick, NOTICES_MS); });
  noticesTick();
  process.on('SIGTERM', () => stop.abort());
  process.on('SIGINT', () => stop.abort());
  let tool: SellerTool | undefined;
  if (cfg.seller?.command) tool = commandTool(spawnRunner(cfg.seller.command));
  if (cfg.seller?.api) {
    const credential = process.env[cfg.seller.api.credentialEnv];
    if (credential) tool = httpTool(cfg.seller.api.base, credential);
    else if (cfg.seller.api.optional) log(`seller: ${cfg.seller.api.credentialEnv} is empty, so the seller half reads no requests and posts no buy request`);
    else throw new Error(`${cfg.seller.api.credentialEnv} must hold the seller tool's credential; nothing was started`);
  }
  const seller = cfg.seller ? new CrowSellerApp(api, tool ? tool.sink : stubSink, { ...cfg.seller, teamId: cfg.teamId, botUserId: me.userId }, alerts ? { alerts } : {}) : undefined;
  if (seller && tool) {
    const asked = new Set<string>();
    const sellerTool = tool;
    const tick = () => void pollPending(seller, sellerTool, asked).then(() => seller.tickDeals()).catch((e) => log(`seller: could not list requests: ${(e as Error).message}`)).finally(() => { if (!stop.signal.aborted) setTimeout(tick, 10_000); });
    tick();
  }
  if (alerts && cfg.alerts?.sellers?.length) {
    const watch = new SellerWatch(alerts, cfg.alerts.sellers, { ...(cfg.alerts.operator ? { operator: cfg.alerts.operator } : {}), claimed: (id: string) => app.bought.has(id) || (seller?.following.includes(id) ?? false), ...(cfg.token ? { token: cfg.token } : {}), ...(cfg.alerts.vaults ? { vaults: cfg.alerts.vaults } : {}) });
    const watchTick = () => void watch.tick().catch((e) => log(`alerts: could not read the seller deals: ${(e as Error).message}`)).finally(() => { if (!stop.signal.aborted) setTimeout(watchTick, 30_000); });
    watchTick();
  }
  if (alerts) {
    const feedback = new FeedbackWatch(alerts, { ...(cfg.alerts?.operator ? { operator: cfg.alerts.operator } : {}) });
    const feedbackTick = () => void feedback.tick().catch((e) => log(`alerts: could not read the feedback notices: ${(e as Error).message}`)).finally(() => { if (!stop.signal.aborted) setTimeout(feedbackTick, 60_000); });
    feedbackTick();
  }
  log(`Crow's Slack app started for workspace ${cfg.teamId}, ${cfg.channels.length} channel(s)`);
  const handling = new Set<Promise<void>>();
  await runSocket(api, (env) => {
    const p = (async () => { if (!(await seller?.handle(env))) await app.handle(env); })();
    handling.add(p);
    p.then(() => handling.delete(p), () => handling.delete(p));
    return p;
  }, { signal: stop.signal, log });
  const drained = Promise.allSettled([...handling]).then(() => app.idle()).then(() => true, () => true);
  const done = await Promise.race([drained, new Promise<false>((ok) => setTimeout(() => ok(false), DRAIN_MS).unref())]);
  log(done ? 'stopped on a signal' : `stopped on a signal; work still running after ${DRAIN_MS / 1000} s was cut off`);
  process.exit(0);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => { console.error(`Stopped: ${String((e as Error).message).slice(0, 300)}`); process.exit(1); });
}
