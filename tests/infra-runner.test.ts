import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BASE_URL_ENV, KEY_ENV } from '../tools/duet/providers.ts';
// @ts-expect-error: plain .mjs modules with no type declarations
import { socketDown, step, unitProblem, UNITS } from '../infra/runner/heartbeat.mjs';
// @ts-expect-error: as above
import { agentFile, AGENT_DIR, RUNNER, slackConfig } from '../infra/runner/server-config.mjs';

const ROOT = join(import.meta.dirname, '..');
const R = join(ROOT, 'infra/runner');
const read = (f: string) => readFileSync(join(R, f), 'utf8');
const MIN = 60_000;
const SHA = 'b'.repeat(40);

describe('heartbeat', () => {
  it('names a unit that must run and does not, and a resume that keeps failing', () => {
    expect(unitProblem('crow-slack.service', { ActiveState: 'active', SubState: 'running' })).toBeNull();
    expect(unitProblem('crow-slack.service', { ActiveState: 'activating', SubState: 'auto-restart' })).toBe("Crow's Slack app is not running (activating, auto-restart)");
    expect(unitProblem('crow-secrets.service', { ActiveState: 'failed', SubState: 'failed' })).toBe('the secrets loader is not running (failed)');
    expect(unitProblem('crow-procure-resume.service', { ActiveState: 'inactive', SubState: 'dead' })).toBeNull();
    expect(unitProblem('crow-procure-resume.service', { ActiveState: 'failed', SubState: 'failed' })).toMatch(/keeps failing/);
    expect(Object.keys(UNITS)).toEqual(['crow-secrets.service', 'crow-slack.service', 'crow-procure-resume.service']);
  });

  it('reads the socket from the last line the Slack app logged about it', () => {
    const t = '2026-12-02T10:00:00.000Z';
    expect(socketDown([])).toBe(true);
    expect(socketDown([`${t} Crow's Slack app started for workspace T1, 1 channel(s)`])).toBe(true);
    expect(socketDown([`${t} Crow's Slack app started for workspace T1, 1 channel(s)`, `${t} socket: connected`])).toBe(false);
    expect(socketDown([`${t} socket: connected`, `${t} socket: Slack asked to reconnect (refresh_requested)`])).toBe(true);
    expect(socketDown([`${t} socket: connected`, `${t} socket: Slack asked to reconnect (refresh_requested)`, `${t} socket: connected`])).toBe(false);
    expect(socketDown([`${t} socket: connected`, `${t} socket: could not open a connection: fetch failed`])).toBe(true);
  });

  it('alerts once after N minutes, reminds every hour, and says when it is back', () => {
    const p = [{ key: 'crow-slack.service', text: "Crow's Slack app is not running (failed)" }];
    let r = step({}, p, 0, 5);
    expect(r.posts).toEqual([]);
    r = step(r.state, [{ ...p[0], text: 'another state text' }], 4 * MIN, 5);
    expect(r.posts).toEqual([]);
    r = step(r.state, p, 5 * MIN, 5);
    expect(r.posts).toEqual(["down: • Crow's Slack app is not running (failed), for 5 min"]);
    r = step(r.state, p, 30 * MIN, 5);
    expect(r.posts).toEqual([]);
    r = step(r.state, p, 65 * MIN, 5);
    expect(r.posts[0]).toMatch(/^still down: .* for 65 min$/);
    r = step(r.state, [], 66 * MIN, 5);
    expect(r.posts).toEqual(['back: every service runs and the Slack socket is connected.']);
    expect(r.state).toEqual({ problems: {}, alerting: false, lastPost: 66 * MIN });
    expect(step(r.state, [], 67 * MIN, 5).posts).toEqual([]);
  });

  it('forgets a problem that cleared before N minutes', () => {
    const p = [{ key: 'socket', text: 'down' }];
    let r = step({}, p, 0, 5);
    r = step(r.state, [], 2 * MIN, 5);
    r = step(r.state, p, 3 * MIN, 5);
    expect(step(r.state, p, 7 * MIN, 5).posts).toEqual([]);
    expect(step(r.state, p, 8 * MIN, 5).posts).toHaveLength(1);
  });
});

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

  it('gives agent.json the server vault folder and refuses a deployment that did not come', () => {
    const a = { version: 1, agent: '0xa', vaultClient: { dir: '/Users/x/vault-client', commit: SHA } };
    expect(agentFile(a, '/srv/crow/vault-client', '')).toEqual({ ...a, vaultClient: { dir: '/srv/crow/vault-client', commit: SHA } });
    expect(() => agentFile({ ...a, deployment: '/Users/x/d.json' }, '/srv/crow/vault-client', '')).toThrow(/names a deployment file/);
    expect(agentFile({ ...a, deployment: '/Users/x/d.json' }, '/srv/v', '/srv/crow/agent/deployment.json').deployment).toBe('/srv/crow/agent/deployment.json');
    expect(() => agentFile(a, '/srv/v', '/srv/crow/agent/deployment.json')).toThrow(/names none/);
    expect(() => agentFile({ ...a, vaultClient: { dir: '/x', commit: 'main' } }, '/srv/v', '')).toThrow(/pins no vault client commit/);
  });
});

function stubOp(dir: string, values: Record<string, string>, docs: Record<string, string>) {
  writeFileSync(join(dir, 'values.json'), JSON.stringify(values));
  writeFileSync(join(dir, 'docs.json'), JSON.stringify(docs));
  const op = join(dir, 'op');
  writeFileSync(op, `#!/usr/bin/env node
const fs = require('fs');
const a = process.argv.slice(2);
if (!process.env.OP_SERVICE_ACCOUNT_TOKEN) process.exit(9);
fs.appendFileSync(${JSON.stringify(join(dir, 'calls'))}, a.join(' ') + '\\n');
if (a[0] === 'read') { const v = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, 'values.json'))}))[a[2]]; if (v === undefined) { console.error('isn\\'t an item'); process.exit(1); } process.stdout.write(v); process.exit(0); }
if (a[0] === 'document' && a[1] === 'get') { const v = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, 'docs.json'))}))[a[2]]; if (v === undefined) process.exit(1); fs.writeFileSync(a[a.indexOf('--out-file') + 1], v); process.exit(0); }
process.exit(2);
`);
  chmodSync(op, 0o755);
  return op;
}

function loadSecrets(values: Record<string, string>, docs: Record<string, string>, token = 'ops_TESTTOKEN') {
  const dir = mkdtempSync(join(tmpdir(), 'crow-secrets-'));
  const etc = join(dir, 'etc');
  const run = join(dir, 'run');
  spawnSync('mkdir', ['-p', etc, run]);
  if (token) writeFileSync(join(etc, 'op-token'), `${token}\n`, { mode: 0o600 });
  const op = stubOp(dir, values, docs);
  const r = spawnSync('bash', [join(R, 'load-secrets.sh')], { encoding: 'utf8', env: { PATH: process.env['PATH'], CROW_ETC: etc, CROW_RUN: run, CROW_REFS: R, CROW_OP: op } });
  return { ...r, dir, run };
}

const VALUES = {
  'op://crow-runner/runner-slack-bot/credential': 'xoxb-111-SEKRITbot',
  'op://crow-runner/runner-slack-app/credential': 'xapp-1-SEKRITapp',
  'op://crow-runner/runner-anthropic/credential': 'sk-ant-SEKRITmodel',
  'op://crow-runner/runner-deepseek/credential': 'sk-SEKRITdeepseek',
};
const mark = (s: string) => `0xSEKRIT${s}`;
const DOCS = {
  'runner-agent-key': JSON.stringify({ privateKey: mark('agent'), encryptionSecretKey: mark('enc') }),
  'runner-deal-key': JSON.stringify({ encryptionSecretKey: mark('deal') }),
  'runner-gas-key': JSON.stringify({ privateKey: mark('gas') }),
};

describe('load-secrets.sh', () => {
  it('writes each secret into memory files of mode 0400 and prints no value', () => {
    const r = loadSecrets(VALUES, DOCS);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(r.run, 'slack.env'), 'utf8')).toBe("SLACK_BOT_TOKEN='xoxb-111-SEKRITbot'\nSLACK_APP_TOKEN='xapp-1-SEKRITapp'\n");
    expect(readFileSync(join(r.run, 'runner/runner.env'), 'utf8')).toBe("HOLDBACK_AGENT_ANTHROPIC_API_KEY='sk-ant-SEKRITmodel'\nHOLDBACK_AGENT_OPENAI_COMPATIBLE_API_KEY='sk-SEKRITdeepseek'\nHOLDBACK_AGENT_OPENAI_COMPATIBLE_BASE_URL='https://api.deepseek.com'\n");
    for (const f of ['agent-key.json', 'deal-key.json', 'gas-key.json']) expect(statSync(join(r.run, 'runner/keys', f)).mode & 0o777).toBe(0o400);
    for (const f of ['slack.env', 'runner/runner.env']) expect(statSync(join(r.run, f)).mode & 0o777).toBe(0o400);
    expect(JSON.parse(readFileSync(join(r.run, 'runner/keys/agent-key.json'), 'utf8')).privateKey).toBe('0xSEKRITagent');
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/SEKRIT|TESTTOKEN/);
    expect(r.stdout).toMatch(/1 optional item\(s\) not in the vault/);
    expect(readdirSync(join(r.run, 'runner'))).toEqual(['keys', 'runner.env']);
  });

  it('adds the optional RPC when the vault has it', () => {
    const r = loadSecrets({ ...VALUES, 'op://crow-runner/runner-sepolia-rpc/credential': 'https://rpc.example/SEKRITpath' }, DOCS);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(r.run, 'runner/runner.env'), 'utf8')).toMatch(/\nCREST_RPC='https:\/\/rpc\.example\/SEKRITpath'\n$/);
  });

  it('stops on a missing token, item, document or a value it cannot quote, and leaves no file behind', () => {
    const noToken = loadSecrets(VALUES, DOCS, '');
    expect(noToken.status).toBe(1);
    expect(noToken.stderr).toMatch(/no service-account token/);
    const less: Record<string, string> = { ...VALUES };
    delete less['op://crow-runner/runner-anthropic/credential'];
    const noItem = loadSecrets(less, DOCS);
    expect(noItem.status).toBe(1);
    expect(noItem.stderr).toMatch(/could not read op:\/\/crow-runner\/runner-anthropic\/credential/);
    expect(existsSync(join(noItem.run, 'runner/runner.env'))).toBe(false);
    const noDoc = loadSecrets(VALUES, { ...DOCS, 'runner-gas-key': 'not json' });
    expect(noDoc.status).toBe(1);
    expect(noDoc.stderr).toMatch(/runner-gas-key is not the agent folder's gas-key.json/);
    expect(readdirSync(join(noDoc.run, 'runner/keys')).sort()).toEqual(['agent-key.json', 'deal-key.json']);
    const quoted = loadSecrets({ ...VALUES, 'op://crow-runner/runner-deepseek/credential': "sk-'SEKRIT" }, DOCS);
    expect(quoted.status).toBe(1);
    expect(quoted.stderr).toMatch(/holds a quote or a line break/);
    expect(quoted.stderr).not.toMatch(/SEKRIT/);
  });
});

describe('procure.sh', () => {
  const run = (args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'crow-procure-'));
    const env = join(dir, 'runner.env');
    writeFileSync(env, '');
    const node = join(dir, 'node');
    writeFileSync(node, '#!/bin/sh\necho "$@"\n');
    chmodSync(node, 0o755);
    return spawnSync('bash', [join(R, 'procure.sh'), ...args], { encoding: 'utf8', env: { PATH: process.env['PATH'], CROW_AGENT: dir, CROW_RUNNER_ENV: env, CROW_NODE: node, CROW_HOLDBACK: '/srv/crow/holdback' } });
  };

  it('takes only the job commands on the one agent folder', () => {
    expect(run(['setup', '/x']).status).toBe(2);
    expect(run(['run', '/somewhere/else', '--job-id', 'j']).stderr).toMatch(/only the agent folder/);
  });

  it('starts procure.ts with the runner env file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crow-procure-'));
    const env = join(dir, 'runner.env');
    writeFileSync(env, '');
    const node = join(dir, 'node');
    writeFileSync(node, '#!/bin/sh\necho "$@"\n');
    chmodSync(node, 0o755);
    const r = spawnSync('bash', [join(R, 'procure.sh'), 'show', dir, 'job1', 'status'], { encoding: 'utf8', env: { PATH: process.env['PATH'], CROW_AGENT: dir, CROW_RUNNER_ENV: env, CROW_NODE: node, CROW_HOLDBACK: '/srv/crow/holdback' } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(`--no-warnings --env-file=${env} /srv/crow/holdback/tools/procure/procure.ts show ${dir} job1 status`);
  });
});

describe('the files that go to the server', () => {
  it('reads the runner model keys under the names the runner uses', () => {
    const names = read('runner.refs').split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split('=')[0]);
    expect(names).toEqual([KEY_ENV.anthropic, KEY_ENV.deepseek, BASE_URL_ENV]);
  });

  it('names only the vault crow-runner, field credential, and one item per name', () => {
    const refs = ['slack.refs', 'runner.refs', 'runner.optional.refs'].flatMap((f) => read(f).split('\n')).filter((l) => l.includes('op://'));
    for (const l of refs) expect(l).toMatch(/^[A-Z_]+=op:\/\/crow-runner\/runner-[a-z-]+\/credential$/);
    const items = refs.map((l) => l.split('/')[3]);
    expect(new Set(items).size).toBe(items.length);
  });

  it('lets the Slack app user start the wrapper as crow-runner and nothing else', () => {
    const rules = read('sudoers.crow').split('\n').filter((l) => l && !l.startsWith('#'));
    expect(rules).toEqual(['Defaults:crow-slack env_reset, !lecture', 'crow-slack ALL=(crow-runner) NOPASSWD: /usr/local/lib/crow/procure.sh']);
  });

  it('starts every service from a file install.sh installs, as a user other than root', () => {
    const install = read('install.sh');
    for (const f of ['load-secrets.sh', 'procure.sh', 'heartbeat.mjs', 'slack.refs', 'runner.refs', 'runner.optional.refs']) expect(install).toContain(`"$R/${f}"`);
    for (const u of ['crow-slack.service', 'crow-procure-resume.service']) expect(read(`systemd/${u}`)).toMatch(/^User=crow-/m);
    expect(read('systemd/crow-heartbeat.service')).toMatch(/^DynamicUser=yes$/m);
    expect(read('systemd/crow-slack.service')).toMatch(/^Restart=always$/m);
    expect(read('systemd/crow-slack.service')).toMatch(/^Requires=crow-secrets.service$/m);
  });

  it('holds no secret and no reference to one in the cloud-init file or the units', () => {
    const files = ['cloud-init.yaml', ...readdirSync(join(R, 'systemd')).map((f) => `systemd/${f}`)];
    for (const f of files) expect(read(f)).not.toMatch(/op:\/\/|xox[abp]-|xapp-|sk-ant|hooks\.slack\.com\/services\/[A-Z0-9]/);
  });
});
