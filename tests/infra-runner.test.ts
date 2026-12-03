import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BASE_URL_ENV, KEY_ENV } from '../tools/duet/providers.ts';
import { loadSecrets, mark } from './infra-op-stub.ts';
// @ts-expect-error: plain .mjs modules with no type declarations
import { agentFile, AGENT_DIR, RUNNER, slackConfig } from '../infra/runner/server-config.mjs';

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

  it('adds the optional RPC when the vault has it', () => {
    const r = loadSecrets(MANIFEST, { ...VALUES, 'op://crow-runner/runner-sepolia-rpc/credential': 'https://rpc.example/SEKRITpath' }, DOCS, { refs: R });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(r.run, 'runner/runner.env'), 'utf8')).toMatch(/\nCREST_RPC='https:\/\/rpc\.example\/SEKRITpath'\n$/);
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

  it('starts procure.ts with the runner env file for each shape the Slack app sends', () => {
    const shapes = [
      ['run', dir, '--job-id', 'slack-T0ABC-1764700000.123456', '--requester', who, '-'],
      ['approve', dir, req, 'fund', '--by', who],
      ['approve', dir, req, 'skip', '--by', who],
      ...['status', 'details', 'why', 'work', 'chart'].map((w) => ['show', dir, 'job-1', w]),
      ['check', dir],
      ['resume', dir],
    ];
    for (const a of shapes) {
      const r = run(a);
      expect(r.status, `${a.join(' ')}: ${r.stderr}`).toBe(0);
      expect(r.stdout.trim()).toBe(`--no-warnings --env-file=${env} /srv/crow/holdback/tools/procure/procure.ts ${a.join(' ')}`);
    }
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
      ['approve', dir, 'r-short', 'fund', '--by', who],
      ['approve', dir, req, 'maybe', '--by', who],
      ['approve', dir, req, 'fund', '--by', 'slack:T0ABC:U0ABC x'],
      ['check', dir, '--rpc', 'https://evil.example'],
      ['resume', dir, 'x'],
    ];
    for (const a of refused) {
      const r = run(a);
      expect(r.status, a.join(' ')).toBe(2);
      expect(r.stdout, a.join(' ')).toBe('');
    }
    expect(run(['show', '/somewhere/else', 'job-1', 'status']).stderr).toMatch(/only the agent folder/);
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
    for (const f of ['procure.sh', 'secrets.manifest', 'heartbeat.json', 'slack.refs', 'runner.refs', 'runner.optional.refs']) expect(install).toContain(`"$R/${f}"`);
    for (const u of ['crow-slack.service', 'crow-procure-resume.service']) expect(read(`systemd/${u}`)).toMatch(/^User=crow-/m);
    expect(read('systemd/crow-slack.service')).toMatch(/^Restart=always$/m);
    expect(read('systemd/crow-slack.service')).toMatch(/^Requires=crow-secrets.service$/m);
  });

  it('pins one Node release of the major version .nvmrc names, for both server architectures', () => {
    const pins = readFileSync(join(ROOT, 'infra/host/node.sha256'), 'utf8').trim().split('\n');
    expect(pins).toHaveLength(2);
    for (const l of pins) expect(l).toMatch(/^[0-9a-f]{64} {2}node-v\d+\.\d+\.\d+-linux-(x64|arm64)\.tar\.xz$/);
    const versions = new Set(pins.map((l) => l.match(/node-(v[\d.]+)-/)![1]));
    expect(versions.size).toBe(1);
    expect([...versions][0]!.split('.')[0]).toBe(`v${readFileSync(join(ROOT, '.nvmrc'), 'utf8').replace(/\D/g, '')}`);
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

  it('holds no secret, and no reference to one outside the refs files', () => {
    const files = ['secrets.manifest', 'heartbeat.json', ...readdirSync(join(R, 'systemd')).map((f) => `systemd/${f}`)];
    for (const f of files) expect(read(f)).not.toMatch(/op:\/\/|xox[abp]-|xapp-|sk-ant|hooks\.slack\.com\/services\/[A-Z0-9]/);
  });
});
