import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { jobIdFor } from '../apps/slack-app/src/app.ts';
import { BASE_URL_ENV, KEY_ENV } from '../tools/duet/providers.ts';
import { loadSecrets, mark } from './infra-op-stub.ts';
// @ts-expect-error: plain .mjs modules with no type declarations
import { agentFile, AGENT_DIR, AGENT_LINK, OWNER_DIR, OWNER_RUNNER, ownerFile, RUNNER, SELLER_TOOL_ENV, SELLER_TOOL_ITEM, slackConfig } from '../infra/runner/server-config.mjs';

const ROOT = join(import.meta.dirname, '..');
const R = join(ROOT, 'infra/runner');
const read = (f: string) => readFileSync(join(R, f), 'utf8');
const SHA = 'b'.repeat(40);

describe('server config', () => {
  const mac = { teamId: 'T0ABC', channels: ['C0ABC'], requesters: ['U0A'], approvers: ['U0A'], folder: '/Users/x/crow-procure/agent', runner: ['node', '--env-file=/Users/x/.env', '/Users/x/procure.ts'], owner: { dir: '/Users/x/owner', owners: ['U0A'], command: ['node', 'owner.ts'] }, seller: { channel: 'C0S', owners: ['U0A'], command: ['x'] }, token: { symbol: 'tUSDC', decimals: 6 } };

  it('points the Slack app at the server runner and keeps the owner signer and seller tool off', () => {
    const r = slackConfig(mac);
    expect(r.config).toEqual({ teamId: 'T0ABC', channels: ['C0ABC'], requesters: ['U0A'], approvers: ['U0A'], folder: AGENT_DIR, runner: RUNNER, token: { symbol: 'tUSDC', decimals: 6 } });
    expect(r.notes).toHaveLength(2);
    expect(RUNNER).toEqual(['sudo', '-n', '-u', 'crow-runner', '/usr/local/lib/crow/procure.sh']);
    expect(slackConfig({ teamId: 'T0ABC' }).notes).toEqual([]);
    expect(() => slackConfig([])).toThrow(/not a JSON object/);
  });

  it('keeps the seller half on when it names an https seller tool, with the credential from the server\'s own variable', () => {
    const seller = { channel: 'C0S', owners: ['U0A'], name: "Crow's seller", api: { base: 'https://seller.example', credentialEnv: 'MAC_SELLER_CREDENTIAL' } };
    const r = slackConfig({ ...mac, seller });
    expect(r.config.seller).toEqual({ ...seller, api: { base: 'https://seller.example', credentialEnv: SELLER_TOOL_ENV, optional: true } });
    expect(SELLER_TOOL_ENV).toBe('CROW_SELLER_TOOL_CREDENTIAL');
    expect(r.notes.join(' ')).toContain(`${SELLER_TOOL_ITEM} (as ${SELLER_TOOL_ENV})`);
    expect(read('slack.optional.refs')).toBe(`${SELLER_TOOL_ENV}=op://crow-runner/${SELLER_TOOL_ITEM}/credential\n`);
    expect(slackConfig({ ...mac, seller: { ...seller, command: ['x'] } }).config.seller).not.toHaveProperty('command');
    for (const base of ['http://127.0.0.1:8787', 'https://user:pw@seller.example', 'seller.example', undefined]) expect(() => slackConfig({ ...mac, seller: { ...seller, api: { ...seller.api, base } } })).toThrow(/seller\.api\.base/);
  });

  it('keeps vault changes on for a vault owned by a passkey, through the owner wrapper on the server owner folder', () => {
    const r = slackConfig({ ...mac, owner: { ...mac.owner, server: 'passkey' } });
    expect(r.config.owner).toEqual({ dir: OWNER_DIR, owners: ['U0A'], command: OWNER_RUNNER });
    expect(OWNER_RUNNER).toEqual(['sudo', '-n', '-u', 'crow-runner', '/usr/local/lib/crow/owner.sh']);
    expect(slackConfig({ ...r.config, owner: { ...r.config.owner, server: 'passkey' } }).config).toEqual(r.config);
    expect(slackConfig({ ...mac, owner: { ...mac.owner, server: 'key' } }).config.owner).toBeUndefined();
    expect(() => slackConfig({ ...mac, owner: { ...mac.owner, server: 'passkey', owners: ['B0BOT'] } })).toThrow(/owner\.owners/);
    const W = `0x${'Cb'.repeat(20)}`;
    expect(slackConfig({ ...mac, owner: { ...mac.owner, server: 'passkey', wallets: [W] } }).config.owner).toEqual({ dir: OWNER_DIR, owners: ['U0A'], command: OWNER_RUNNER, wallets: [W.toLowerCase()] });
    expect(() => slackConfig({ ...mac, owner: { ...mac.owner, server: 'passkey', wallets: ['me'] } })).toThrow(/owner\.wallets/);
    expect(slackConfig({ ...mac, owner: { ...mac.owner, server: 'passkey', wallets: [W, W.toLowerCase(), W.toUpperCase().replace('0X', '0x')] } }).config.owner.wallets).toEqual([W.toLowerCase()]);
  });

  it('writes the server owner.json from agent.json: no key, approve.crow.direct, passkey only', () => {
    const o = ownerFile({ version: 1, vault: `0x${'BE'.repeat(20)}` });
    expect(o).toEqual({ vault: `0x${'be'.repeat(20)}`, agentLink: AGENT_LINK, decimals: 6, closeOldGrant: true, passkeyOnly: true, approve: { base: 'https://approve.crow.direct', signed: false } });
    expect(o).not.toHaveProperty('key');
    expect(() => ownerFile({ version: 1 })).toThrow(/names no vault/);
    expect(ownerFile({ version: 1, vault: `0x${'BE'.repeat(20)}` }, { owner: { wallets: [`0x${'cb'.repeat(20)}`] } }).wallets).toEqual([`0x${'cb'.repeat(20)}`]);
    expect(() => ownerFile({ version: 1, vault: `0x${'BE'.repeat(20)}` }, { owner: { wallets: ['0xnope'] } })).toThrow(/owner\.wallets/);
  });

  it('prints the server config when run from a copy reached through a symbolic link, as deploy.sh runs it', () => {
    const real = mkdtempSync(join(tmpdir(), 'crow-deploy-real-'));
    copyFileSync(join(R, 'server-config.mjs'), join(real, 'server-config.mjs'));
    const linked = join(mkdtempSync(join(tmpdir(), 'crow-deploy-')), 'work');
    symlinkSync(real, linked);
    const config = join(real, 'config.json');
    writeFileSync(config, JSON.stringify(mac));
    const r = spawnSync(process.execPath, [join(linked, 'server-config.mjs'), 'slack', config], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ teamId: 'T0ABC', folder: AGENT_DIR, runner: RUNNER });
  });

  it('gives agent.json the server vault folder and refuses a deployment that did not come', () => {
    const a = { version: 1, agent: '0xa', vaultClient: { dir: '/Users/x/vault-client', commit: SHA } };
    expect(agentFile(a, '/srv/crow/vault-client', '')).toEqual({ ...a, vaultClient: { dir: '/srv/crow/vault-client', commit: SHA } });
    expect(() => agentFile({ ...a, deployment: '/Users/x/d.json' }, '/srv/crow/vault-client', '')).toThrow(/names a deployment file/);
    expect(agentFile({ ...a, deployment: '/Users/x/d.json' }, '/srv/v', '/srv/crow/agent/deployment.json').deployment).toBe('/srv/crow/agent/deployment.json');
    expect(() => agentFile(a, '/srv/v', '/srv/crow/agent/deployment.json')).toThrow(/names none/);
    expect(() => agentFile({ ...a, vaultClient: { dir: '/x', commit: 'main' } }, '/srv/v', '')).toThrow(/pins no vault client commit/);
  });
});

const MANIFEST = readFileSync(join(R, 'secrets.manifest'), 'utf8').replaceAll('/run/crow', '{run}').replaceAll('/usr/local/lib/crow', '{refs}');
const VALUES = {
  'op://crow-runner/runner-slack-bot/credential': 'xoxb-111-SEKRITbot',
  'op://crow-runner/runner-slack-app/credential': 'xapp-1-SEKRITapp',
  'op://crow-runner/runner-anthropic/credential': 'sk-ant-SEKRITmodel',
  'op://crow-runner/runner-deepseek/credential': 'sk-SEKRITdeepseek',
};
const DOCS = {
  'runner-agent-key': JSON.stringify({ privateKey: mark('agent'), encryptionSecretKey: mark('enc') }),
  'runner-deal-key': JSON.stringify({ encryptionSecretKey: mark('deal') }),
  'runner-gas-key': JSON.stringify({ privateKey: mark('gas') }),
};

describe("the runner's secrets manifest", () => {
  it('gives the Slack app its tokens and the runner its model keys and key files, each mode 0400', () => {
    const r = loadSecrets(MANIFEST, VALUES, DOCS, { refs: R });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(r.run, 'slack.env'), 'utf8')).toBe("SLACK_BOT_TOKEN='xoxb-111-SEKRITbot'\nSLACK_APP_TOKEN='xapp-1-SEKRITapp'\n");
    expect(readFileSync(join(r.run, 'runner/runner.env'), 'utf8')).toBe("HOLDBACK_AGENT_ANTHROPIC_API_KEY='sk-ant-SEKRITmodel'\nHOLDBACK_AGENT_OPENAI_COMPATIBLE_API_KEY='sk-SEKRITdeepseek'\nHOLDBACK_AGENT_OPENAI_COMPATIBLE_BASE_URL='https://api.deepseek.com'\n");
    for (const f of ['agent-key.json', 'deal-key.json', 'gas-key.json']) expect(statSync(join(r.run, 'runner/keys', f)).mode & 0o777).toBe(0o400);
    for (const f of ['slack.env', 'runner/runner.env']) expect(statSync(join(r.run, f)).mode & 0o777).toBe(0o400);
    expect(JSON.parse(readFileSync(join(r.run, 'runner/keys/agent-key.json'), 'utf8')).privateKey).toBe(mark('agent'));
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/SEKRIT|TESTTOKEN/);
    expect(readdirSync(join(r.run, 'runner')).sort()).toEqual(['keys', 'runner.env']);
  });

  it('adds the optional RPC and the seller tool\'s credential when the vault has them', () => {
    const r = loadSecrets(MANIFEST, { ...VALUES, 'op://crow-runner/runner-sepolia-rpc/credential': 'https://rpc.example/SEKRITpath', 'op://crow-runner/runner-seller-tool/credential': 'SEKRITseller' }, DOCS, { refs: R });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(r.run, 'runner/runner.env'), 'utf8')).toMatch(/\nCREST_RPC='https:\/\/rpc\.example\/SEKRITpath'\n$/);
    expect(readFileSync(join(r.run, 'slack.env'), 'utf8')).toBe("SLACK_BOT_TOKEN='xoxb-111-SEKRITbot'\nSLACK_APP_TOKEN='xapp-1-SEKRITapp'\nCROW_SELLER_TOOL_CREDENTIAL='SEKRITseller'\n");
    expect(readFileSync(join(r.run, 'runner/runner.env'), 'utf8')).not.toContain('SEKRITseller');
  });

  it('stops when a key document is missing', () => {
    const r = loadSecrets(MANIFEST, VALUES, { ...DOCS, 'runner-gas-key': 'not json' }, { refs: R });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/runner-gas-key is not gas-key.json/);
  });
});

describe('procure.sh', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crow-procure-'));
  const env = join(dir, 'runner.env');
  writeFileSync(env, '');
  const node = join(dir, 'node');
  writeFileSync(node, '#!/bin/sh\necho "$@"\n');
  chmodSync(node, 0o755);
  const run = (args: string[]) => spawnSync('bash', [join(R, 'procure.sh'), ...args], { encoding: 'utf8', env: { PATH: process.env['PATH'], CROW_AGENT: dir, CROW_RUNNER_ENV: env, CROW_NODE: node, CROW_HOLDBACK: '/srv/crow/holdback' } });
  const who = 'slack:T0ABC:U0ABC';
  const req = `r-${'a1'.repeat(12)}`;

  const job = jobIdFor('C0ABC', '1764700000.123456');

  const sentByTheApp = (): string[][] => {
    const app = readFileSync(join(ROOT, 'apps/slack-app/src/app.ts'), 'utf8');
    const calls = [...app.matchAll(/this\.runner\(\[(.*?)\][,)]/g)].map((m) => m[1]!);
    expect(calls).toHaveLength([...app.matchAll(/this\.runner\b(?! = )/g)].length);
    const values: Record<string, string[][]> = {
      'this.c.folder': [[dir]], jobId: [[job]], 'job.jobId': [[job]], '`${jobId}.r`': [[`${job}.r`]], requestId: [[req]], answer: [['fund'], ['skip']],
      '`slack:${teamId}:${who}`': [[who]], '`slack:${teamId}:${user}`': [[who]], 'c.task': [['squares']],
    };
    const expand = (list: string): string[][] => list.split(', ').filter(Boolean).reduce<string[][]>((rows, part) => {
      const word = /^'([^']*)'$/.exec(part)?.[1];
      const options = word !== undefined ? [[word]] : values[part];
      if (!options) throw new Error(`the Slack app sends ${part}: give it an example value here`);
      return rows.flatMap((row) => options.map((o) => [...row, ...o]));
    }, [[]]);
    values['...extra'] = [...app.matchAll(/this\.startJob\([^[]*\[(.*?)\]\)/g)].flatMap((m) => expand(m[1]!));
    return calls.flatMap(expand);
  };

  it('starts procure.ts with the runner env file for every command the Slack app sends', () => {
    const sent = sentByTheApp();
    expect(sent).toContainEqual(['rehearse', dir, '--job-id', `${job}.r`, '--requester', who, '--reuse-today', '-']);
    expect(sent).toContainEqual(['run', dir, '--job-id', job, '--requester', who, '-']);
    expect(sent).toContainEqual(['run', dir, '--job-id', job, '--requester', who, '--seller-consent', 'squares', '-']);
    const shapes = [...sent, ['show', dir, job, 'why'], ['check', dir], ['resume', dir]];
    for (const a of shapes) {
      const r = run(a);
      expect(r.status, `${a.join(' ')}: ${r.stderr}`).toBe(0);
      expect(r.stdout.trim()).toBe(`--no-warnings --env-file=${env} /srv/crow/holdback/tools/procure/procure.ts ${a.join(' ')}`);
    }
  });

  it('follows the funded deals of every agent folder, the first and each adopted one, with one resume', () => {
    const all = mkdtempSync(join(tmpdir(), 'crow-agents-all-'));
    for (const f of ['initial', 'agent-0a1b2c3d', 'agent-11223344', 'agent-nothex12', 'owner', 'agent-99887766']) mkdirSync(join(all, f));
    for (const f of ['initial', 'agent-0a1b2c3d', 'agent-11223344', 'agent-nothex12', 'owner']) writeFileSync(join(all, f, 'agent.json'), '{}');
    const r = spawnSync('bash', [join(R, 'procure.sh'), 'resume', all], { encoding: 'utf8', env: { PATH: process.env['PATH'], CROW_AGENT: dir, CROW_AGENTS: all, CROW_RUNNER_ENV: env, CROW_NODE: node, CROW_HOLDBACK: '/srv/crow/holdback' } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim().split('\n').sort()).toEqual(['initial', 'agent-0a1b2c3d', 'agent-11223344'].map((f) => `--no-warnings --env-file=${env} /srv/crow/holdback/tools/procure/procure.ts resume ${join(all, f)}`).sort());
    expect(spawnSync('bash', [join(R, 'procure.sh'), 'resume', all, 'x'], { encoding: 'utf8', env: { PATH: process.env['PATH'], CROW_AGENT: dir, CROW_AGENTS: all, CROW_RUNNER_ENV: env, CROW_NODE: node } }).status).toBe(2);
    expect(spawnSync('bash', [join(R, 'procure.sh'), 'check', all], { encoding: 'utf8', env: { PATH: process.env['PATH'], CROW_AGENT: dir, CROW_AGENTS: all, CROW_RUNNER_ENV: env, CROW_NODE: node } }).status).toBe(2);
  });

  it('refuses any other command, folder or argument', () => {
    const refused = [
      ['setup', dir],
      ['run', '/somewhere/else', '--job-id', 'job-1', '--requester', who, '-'],
      ['show', dir, '../../../../tmp/p', 'work'],
      ['show', dir, 'job/../../x', 'work'],
      ['show', dir, 'job-1', 'work', 'extra'],
      ['show', dir, 'job-1', 'file'],
      ['run', dir, '--job-id', 'job-1', '--requester', who, '--ask', '-'],
      ['run', dir, '--job-id', 'job-1', '--requester', who, 'buy everything'],
      ['run', dir, '--job-id', '../x', '--requester', who, '-'],
      ['run', dir, '--job-id', 'job-1', '--requester', 'terminal', '-'],
      ['run', dir, '--job-id', 'job-1', '--requester', who, '--seller-consent', '--ask', '-'],
      ['run', dir, '--job-id', 'job-1', '--requester', who, '--seller-consent', 'squares', 'buy everything'],
      ['rehearse', '/somewhere/else', '--job-id', 'job-1.r', '--requester', who, '--reuse-today', '-'],
      ['rehearse', dir, '--job-id', 'job-1', '--requester', who, '--reuse-today', '-'],
      ['rehearse', dir, '--job-id', '../x.r', '--requester', who, '--reuse-today', '-'],
      ['rehearse', dir, '--job-id', 'job-1.r', '--requester', 'terminal', '--reuse-today', '-'],
      ['rehearse', dir, '--job-id', 'job-1.r', '--requester', who, '-'],
      ['rehearse', dir, '--job-id', 'job-1.r', '--requester', who, '--reuse-today', 'buy everything'],
      ['tasks', dir, 'x'],
      ['approve', dir, 'r-short', 'fund', '--by', who],
      ['approve', dir, req, 'maybe', '--by', who],
      ['approve', dir, req, 'fund', '--by', 'slack:T0ABC:U0ABC x'],
      ['check', dir, '--rpc', 'https://evil.example'],
      ['resume', dir, 'x'],
      ['notices', dir, 'x'],
      ['notices', '/tmp'],
    ];
    for (const a of refused) {
      const r = run(a);
      expect(r.status, a.join(' ')).toBe(2);
      expect(r.stdout, a.join(' ')).toBe('');
    }
    expect(run(['show', '/somewhere/else', 'job-1', 'status']).stderr).toMatch(/only the agent folder/);
  });
});

describe('owner.sh', () => {
  const agents = mkdtempSync(join(tmpdir(), 'crow-agents-'));
  const owner = join(agents, 'owner');
  mkdirSync(owner);
  const env = join(agents, 'runner.env');
  writeFileSync(env, '');
  const node = join(agents, 'node');
  writeFileSync(node, '#!/bin/sh\necho "$@"\n');
  chmodSync(node, 0o755);
  const flock = join(agents, 'flock');
  writeFileSync(flock, '#!/bin/sh\nshift 3\nexec "$@"\n');
  chmodSync(flock, 0o755);
  const run = (args: string[]) => spawnSync('bash', [join(R, 'owner.sh'), ...args], { encoding: 'utf8', env: { PATH: process.env['PATH'], CROW_AGENTS: agents, CROW_RUNNER_ENV: env, CROW_NODE: node, CROW_FLOCK: flock, CROW_HOLDBACK: '/srv/crow/holdback' } });
  const realFlock = ['/usr/bin/flock', '/bin/flock'].find((f) => existsSync(f));

  it.skipIf(!realFlock)('runs two plans one after the other, never at once, so two asks cannot set up one agent folder twice', async () => {
    const slow = join(agents, 'slow-node');
    const log = join(agents, 'order.log');
    writeFileSync(slow, `#!/bin/sh\necho "start $$" >> ${log}\nsleep 1\necho "end $$" >> ${log}\n`);
    chmodSync(slow, 0o755);
    const plan = () => new Promise<number>((done) => {
      const c = spawn('bash', [join(R, 'owner.sh'), 'plan', owner, 'seller', 'the', 'robotics', 'lab'], { env: { PATH: process.env['PATH'], CROW_AGENTS: agents, CROW_RUNNER_ENV: env, CROW_NODE: slow, CROW_FLOCK: realFlock!, CROW_HOLDBACK: '/srv/crow/holdback' } });
      c.on('close', (code) => done(code ?? 1));
    });
    expect(await Promise.all([plan(), plan()])).toEqual([0, 0]);
    const kinds = readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split(' ')[0]);
    expect(kinds).toEqual(['start', 'end', 'start', 'end']);
  });

  it('starts owner.ts for show, plan and adopt in the shapes the Slack app sends', () => {
    const shapes = [
      ['show', owner],
      ['plan', owner, 'limits', '250', '250', '1000'],
      ['plan', owner, 'limits', '0.5', '2.25', '1000.000001'],
      ['plan', owner, 'seller', 'the', 'robotics', 'lab'],
      ['plan', owner, 'seller', `0x${'69'.repeat(20)}`],
      ['plan', owner, 'seller', "Crow's", 'test', 'seller'],
      ['plan', owner, 'pause'],
      ['plan', owner, 'resume'],
      ['adopt', owner, join(agents, 'agent-0a1b2c3d')],
      ['setup', owner, '250', '500', '2000', '2000', '30', 'owner'],
      ['setup', owner, '1', '1', '1', '1', '99999', 'bot'],
      ['cancel-setup', owner],
      ['adopt-vault', owner, join(agents, 'agent-0a1b2c3d')],
      ['register', owner, 'owner'],
      ['register', owner, 'bot'],
      ['prune-passkeys', owner],
      ['fund', owner, '1044', '1765086400'],
    ];
    for (const a of shapes) {
      const r = run(a);
      expect(r.status, `${a.join(' ')}: ${r.stderr}`).toBe(0);
      expect(r.stdout.trim()).toBe(`--no-warnings --env-file=${env} /srv/crow/holdback/tools/procure/owner.ts ${a.join(' ')}`);
    }
  });

  it('refuses the approval commands, any other folder and any other argument', () => {
    const h = `0x${'ab'.repeat(32)}`;
    const refused = [
      ['request', owner, h, 'slack:T0ABC:U0ABC'],
      ['sign', owner, h],
      ['watch', owner],
      ['status', owner, h],
      ['show', '/somewhere/else'],
      ['show', `${owner}/`],
      ['show', owner, 'extra'],
      ['plan', owner, 'limits', '250', '250'],
      ['plan', owner, 'limits', '1e3', '250', '1000'],
      ['plan', owner, 'limits', '-1', '250', '1000'],
      ['plan', owner, 'limits', '250', '250', '1000.0000001'],
      ['plan', owner, 'seller'],
      ['plan', owner, 'seller', '--rpc', 'https://evil.example'],
      ['plan', owner, 'seller', '$(id)'],
      ['plan', owner, 'seller', ...Array(13).fill('lab')],
      ['plan', owner, 'pause', 'now'],
      ['plan', owner, 'close'],
      ['adopt', owner, '/tmp/agent-0a1b2c3d'],
      ['adopt', owner, join(agents, 'agent-0a1b2c3d', '..', 'owner')],
      ['adopt', owner, join(agents, 'agent-0A1B2C3D')],
      ['adopt', owner, join(agents, 'agent-0a1b2c3d'), 'x'],
      ['setup', owner, '250', '500', '2000', '2000'],
      ['setup', owner, '250', '500', '2000', '2000', '30', 'x'],
      ['setup', owner, '250', '500', '2000', '2000', '30'],
      ['setup', owner, '250', '500', '2000', '2000', '30', 'owner', 'x'],
      ['cancel-setup', owner, 'x'],
      ['fund', owner, '1044'],
      ['fund', owner, '1044.5', '1765086400'],
      ['fund', owner, '0', '1765086400'],
      ['fund', owner, '1044', '176508640'],
      ['fund', owner, '1044', '--rpc'],
      ['fund', owner, '1044', '1765086400', 'x'],
      ['fund', '/somewhere/else', '1044', '1765086400'],
      ['setup', owner, '2.5', '500', '2000', '2000', '30'],
      ['setup', owner, '0', '500', '2000', '2000', '30'],
      ['setup', owner, '250', '500', '2000', '2000', '100000'],
      ['setup', owner, '250', '500', '2000', '-1', '30'],
      ['setup', owner, '250', '500', '2000', '2000', '--rpc'],
      ['setup', owner, '250', '500', '2000', '$(id)', '30'],
      ['setup', '/somewhere/else', '250', '500', '2000', '2000', '30'],
      ['adopt-vault', owner, '/tmp/agent-0a1b2c3d'],
      ['adopt-vault', owner, join(agents, 'owner')],
      ['adopt-vault', owner, join(agents, 'agent-0a1b2c3d'), 'x'],
      ['adopt-vault', owner, join(agents, 'agent-0a1b2c3d'), `0x${'d1'.repeat(20)}`],
      ['adopt-vault', owner, join(agents, 'agent-0a1b2c3d'), '--seen', `0x${'d1'.repeat(20)}`],
      ['adopt-vault', owner, join(agents, 'agent-0a1b2c3d'), `0x${'d1'.repeat(20)}`, `0x${'d2'.repeat(20)}`],
      ['vault-lookup', owner, join(agents, 'agent-0a1b2c3d')],
      ['register', owner, 'x'],
      ['register', owner],
      ['prune-passkeys', owner, 'x'],
      ['register-owner', owner, 'brave-otter-paints-golden-lanterns'],
      ['register-owner', '/Users/x/crow-slack/config.json', 'brave-otter-paints-golden-lanterns'],
    ];
    for (const a of refused) {
      const r = run(a);
      expect(r.status, a.join(' ')).toBe(2);
      expect(r.stdout, a.join(' ')).toBe('');
    }
    expect(run(['request', owner, h, 'slack:T0ABC:U0ABC']).stderr).toMatch(/approve on approve\.crow\.direct, never here/);
  });
});

describe('an update from the Mac', () => {
  const PIN = 'c'.repeat(40);
  const stub = (f: string, body: string) => { writeFileSync(f, `#!/bin/bash\n${body}`); chmodSync(f, 0o755); };
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), 'crow-update-'));
    const server = join(dir, 'server');
    for (const d of ['home', 'bin', 'server/etc/crow', 'server/srv/crow/agent', 'server/srv/crow/vault-client/out']) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(server, 'etc/crow/slack-config.json'), '{"teamId":"T0ABC"}');
    writeFileSync(join(server, 'srv/crow/agent/agent.json'), JSON.stringify({ version: 1, vaultClient: { dir: '/srv/crow/vault-client', commit: PIN } }));
    stub(join(dir, 'bin/git'), `case "$*" in *" fetch "*) exit 0 ;; *"${server}/srv/crow/vault-client rev-parse HEAD") echo "$BUILT"; exit 0 ;; esac\nPATH="\${PATH#*:}" exec git "$@"\n`);
    stub(join(dir, 'bin/ssh'), `[ -z "$SSH_DOWN" ] || exit 255\nshift 3\ncmd="$*"\ncmd="\${cmd//\\/srv\\/crow/${server}/srv/crow}"\nexec bash -c "\${cmd//\\/etc\\/crow/${server}/etc/crow}"\n`);
    stub(join(dir, 'bin/sudo'), `case "$1" in install) mkdir -p "\${@: -1}" ;; bash) cat > /dev/null; echo "$*" > "${server}/installed" ;; *) exec "$@" ;; esac\n`);
    const incoming = join(server, 'srv/crow/incoming');
    const update = (args: string[] = [], env: Record<string, string> = {}) => {
      const head = spawnSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
      const r = spawnSync('bash', [join(R, 'deploy.sh'), '--host', '192.0.2.1', '--ref', head, '--yes', ...args], { encoding: 'utf8', env: { PATH: `${join(dir, 'bin')}:${process.env['PATH']}`, HOME: join(dir, 'home'), BUILT: PIN, SSH_DOWN: '', ...env } });
      return { ...r, installed: existsSync(join(server, 'installed')), sent: existsSync(incoming) ? readdirSync(incoming).sort() : null };
    };
    return { dir, server, update };
  };

  it('needs only the repository: it sends the Slack app and says what the server keeps', () => {
    const { server, update } = setup();
    const r = update();
    expect(r.status, r.stderr).toBe(0);
    expect(r.sent).toEqual(['slack-app-commit', 'slack-app.tar']);
    expect(readFileSync(join(server, 'installed'), 'utf8')).toMatch(/^bash -s -- --holdback [0-9a-f]{40}\n$/);
    for (const part of ['Vault client', 'Slack app config', 'Owner passkeys', 'Agent folder', 'Staged rules']) expect(r.stdout).toMatch(new RegExp(`^  ${part}: +not sent; the server keeps its own`, 'm'));
  });

  it.each([
    ['the Slack settings', 'etc/crow/slack-config.json', '--config'],
    ['the agent folder', 'srv/crow/agent/agent.json', '--agent'],
    ['the vault client build', 'srv/crow/vault-client/out', '--vault-client'],
  ])('stops before it changes anything when the server has no copy of %s, and names it', (_name, file, option) => {
    const { server, update } = setup();
    rmSync(join(server, file), { recursive: true });
    const r = update();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`the server has no /${file}: pass ${option} `);
    expect([r.sent, r.installed]).toEqual([null, false]);
  });

  it('stops before it changes anything when the server cannot be read, or its vault client build is not at the pinned commit', () => {
    const { update } = setup();
    const down = update([], { SSH_DOWN: '1' });
    expect(down.stderr).toMatch(/could not be read \(ssh exit 255\)\. Nothing was changed/);
    const old = update([], { BUILT: 'd'.repeat(40) });
    expect(old.stderr).toMatch(/pins the vault client at cccccccccccc, and the build on the server is at dddddddddddd: pass --vault-client/);
    for (const r of [down, old]) expect([r.status, r.sent, r.installed]).toEqual([1, null, false]);
  });

  it('sends the Slack settings only when --config names them', () => {
    const { dir, server, update } = setup();
    const config = join(dir, 'settings.json');
    writeFileSync(config, JSON.stringify({ teamId: 'T0NEW', owner: { owners: ['U0A'], server: 'passkey' } }));
    const r = update(['--config', config]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.sent).toEqual(['slack-app-commit', 'slack-app.tar', 'slack-config.json']);
    expect(JSON.parse(readFileSync(join(server, 'srv/crow/incoming/slack-config.json'), 'utf8'))).toMatchObject({ teamId: 'T0NEW', runner: RUNNER, owner: { dir: OWNER_DIR } });
    const register = update(['--register-owner', 'brave-otter-paints-golden-lanterns']);
    expect(register.status).toBe(1);
    expect(register.stderr).toMatch(/--register-owner writes the new owner into the Slack settings: pass --config/);
  });
});

describe('registering an owner at the deploy', () => {
  const mac = () => {
    const dir = mkdtempSync(join(tmpdir(), 'crow-register-'));
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({ teamId: 'T0ABC', owner: { owners: ['U0A'], server: 'passkey' } }));
    return config;
  };

  it('attack.register-deploy-no-terminal: refuses without a terminal to type yes in, even with --yes, before it writes or sends anything', () => {
    const config = mac();
    const before = readFileSync(config, 'utf8');
    for (const extra of [[], ['--yes']]) {
      const r = spawnSync('bash', [join(R, 'deploy.sh'), '--host', '192.0.2.1', '--config', config, '--register-owner', 'brave-otter-paints-golden-lanterns', ...extra], { encoding: 'utf8', input: 'yes\n', env: { PATH: process.env['PATH'], HOME: join(config, '..') } });
      expect(r.status, r.stderr).toBe(1);
      expect(r.stderr).toMatch(/standard input is not a terminal: registering an owner needs a typed yes, and --yes does not give it/);
      expect(r.stderr).not.toMatch(/0x[0-9a-fA-F]{4}/);
    }
    expect(readFileSync(config, 'utf8')).toBe(before);
  });

  it('attack.register-only-deploy: only deploy.sh starts register-owner; the Slack app and the server wrapper cannot write owner.wallets', () => {
    expect(read('deploy.sh')).toContain('"$ROOT/tools/procure/owner.ts" register-owner "$config" "$register"');
    expect(read('owner.sh')).not.toMatch(/register-owner/);
    for (const f of readdirSync(join(ROOT, 'apps/slack-app/src'))) {
      const src = readFileSync(join(ROOT, 'apps/slack-app/src', f), 'utf8');
      expect(src, f).not.toMatch(/register-owner|wallets/);
    }
    const procure = readFileSync(join(ROOT, 'tools/procure/owner.ts'), 'utf8');
    expect(procure.match(/wallets: \[\.\.\.wallets, wallet\]/g)).toHaveLength(1);
    expect(read('install.sh')).toContain('node "$R/server-config.mjs" owner "$A/current/agent.json" ${slack_cfg:+"$slack_cfg"}');
  });
});

describe('the files that go to the server', () => {
  it('reads the runner model keys under the names the runner uses', () => {
    const names = read('runner.refs').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split('=')[0]);
    expect(names).toEqual([KEY_ENV.anthropic, KEY_ENV.deepseek, BASE_URL_ENV]);
  });

  it('names only the vault crow-runner, field credential, and one item per name', () => {
    const refs = ['slack.refs', 'slack.optional.refs', 'runner.refs', 'runner.optional.refs'].flatMap((f) => read(f).split('\n')).filter((l) => l.includes('op://'));
    for (const l of refs) expect(l).toMatch(/^[A-Z0-9_]+=op:\/\/crow-runner\/runner-[a-z0-9-]+\/credential$/);
    const items = refs.map((l) => l.split('/')[3]);
    expect(new Set(items).size).toBe(items.length);
  });

  it('lets the Slack app user start the two wrappers as crow-runner and nothing else', () => {
    const rules = read('sudoers.crow').split('\n').filter((l) => l && !l.startsWith('#'));
    expect(rules).toEqual(['Defaults:crow-slack env_reset, !lecture', 'crow-slack ALL=(crow-runner) NOPASSWD: /usr/local/lib/crow/procure.sh', 'crow-slack ALL=(crow-runner) NOPASSWD: /usr/local/lib/crow/owner.sh']);
  });

  it('reads the pilot seller\'s quote credential under a name a quote task can give as credentialEnv', () => {
    expect(read('runner.optional.refs')).toContain('HOLDBACK_AGENT_PILOT_SCAN_1_QUOTE=op://crow-runner/runner-pilot-scan-1-quote/credential\n');
  });

  it('starts every service from a file install.sh installs, as a user other than root', () => {
    const install = read('install.sh');
    for (const f of ['procure.sh', 'owner.sh', 'secrets.manifest', 'heartbeat.json', 'slack.refs', 'slack.optional.refs', 'runner.refs', 'runner.optional.refs']) expect(install).toContain(`"$R/${f}"`);
    for (const u of ['crow-slack.service', 'crow-procure-resume@.service']) expect(read(`systemd/${u}`)).toMatch(/^User=crow-/m);
    expect(read('systemd/crow-slack.service')).toMatch(/^Restart=always$/m);
    expect(read('systemd/crow-slack.service')).toMatch(/^Requires=crow-secrets.service$/m);
  });

  it('starts a resume run at each start of the Slack app, a second one while the first still runs, and watches the first (crow#1073)', () => {
    expect(readdirSync(join(R, 'systemd')).filter((f) => f.includes('resume'))).toEqual(['crow-procure-resume@.service']);
    const unit = read('systemd/crow-procure-resume@.service');
    expect(unit).toMatch(/^ExecStart=\/usr\/local\/lib\/crow\/procure\.sh resume \/srv\/crow\/agents$/m);
    expect(unit).toMatch(/^Requires=crow-secrets.service$/m);
    expect(unit).not.toMatch(/^\[Install\]/m);
    const post = read('systemd/crow-slack.service').split('\n').filter((l) => l.startsWith('ExecStartPost='));
    expect(post).toEqual(["ExecStartPost=+/bin/sh -c 'if /usr/bin/systemctl is-active -q crow-procure-resume@main.service; then exec /usr/bin/systemctl start --no-block crow-procure-resume@$${INVOCATION_ID}.service; fi; exec /usr/bin/systemctl start --no-block crow-procure-resume@main.service'"]);
    const beat = JSON.parse(read('heartbeat.json'));
    expect(beat.units.filter((u: { unit: string }) => u.unit.includes('resume'))).toEqual([{ unit: 'crow-procure-resume@main.service', name: 'the runner (resume after restart)', mustRun: false }]);
    expect(beat.logs).toContain("-u 'crow-procure-resume@*'");
    const install = read('install.sh');
    expect(install).toContain('host_start crow-slack.service\n');
    expect(install).toContain('systemctl disable --now --quiet crow-procure-resume.service');
    expect(install).toContain('rm -f /etc/systemd/system/crow-procure-resume.service');
    expect(read('sudoers.crow')).not.toContain('systemctl');
  });

  it('pins one Node release of the major version .nvmrc names, for both server architectures', () => {
    const pins = readFileSync(join(ROOT, 'infra/host/node.sha256'), 'utf8').trim().split('\n');
    expect(pins).toHaveLength(2);
    for (const l of pins) expect(l).toMatch(/^[0-9a-f]{64} {2}node-v\d+\.\d+\.\d+-linux-(x64|arm64)\.tar\.xz$/);
    const versions = new Set(pins.map((l) => l.match(/node-(v[\d.]+)-/)![1]));
    expect(versions.size).toBe(1);
    expect([...versions][0]!.split('.')[0]).toBe(`v${readFileSync(join(ROOT, '.nvmrc'), 'utf8').replace(/\D/g, '')}`);
  });

  it('writes owner.json from the agent the runner uses, so a vault set up from chat reaches the owner folder at the next deploy', () => {
    expect(read('install.sh')).toContain('node "$R/server-config.mjs" owner "$A/current/agent.json" ${slack_cfg:+"$slack_cfg"}');
  });
  it('runs install.sh only through main, so a deploy over standard input reads the whole script first', () => {
    const lines = read('install.sh').trimEnd().split('\n');
    const start = lines.indexOf('main() {');
    const end = lines.lastIndexOf('}');
    expect(start).toBeGreaterThan(0);
    const outside = [...lines.slice(0, start), ...lines.slice(end + 1)].filter((l) => l.trim());
    for (const l of outside) expect(l).toMatch(/^(#!\/bin\/bash|set -euo pipefail|umask 022|[A-Z_]+=.+|main "\$@")$/);
    expect(lines.at(-1)).toBe('main "$@"');
  });

  it('checks out in the runner-install job the same commit install.sh installs, so install.sh and base.sh come from one commit', () => {
    const wf = readFileSync(join(ROOT, '.github/workflows/runner-install.yml'), 'utf8');
    const sha = wf.match(/^ {10}SHA: (.+)$/m)?.[1];
    expect(sha).toBe('${{ github.event.pull_request.head.sha || github.sha }}');
    expect(wf.match(/^ {10}ref: (.+)$/m)?.[1]).toBe(sha);
  });
  it('stops ci-test.sh before it installs anything when the checkout is not at the commit it installs', () => {
    const r = spawnSync('bash', [join(R, 'ci-test.sh'), SHA], { encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`install.sh installs holdback at ${SHA} and sources its base.sh from there: check out ${SHA}`);
    expect(r.stderr).not.toContain('Permission denied');
  });

  it('holds no secret, and no reference to one outside the refs files', () => {
    const files = ['secrets.manifest', 'heartbeat.json', ...readdirSync(join(R, 'systemd')).map((f) => `systemd/${f}`)];
    for (const f of files) expect(read(f)).not.toMatch(/op:\/\/|xox[abp]-|xapp-|sk-ant|hooks\.slack\.com\/services\/[A-Z0-9]/);
  });
});
