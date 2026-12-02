import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSecrets, mark } from './infra-op-stub.ts';
// @ts-expect-error: plain .mjs modules with no type declarations
import { readConfig, socketDown, step, unitProblem } from '../infra/host/heartbeat.mjs';

const ROOT = join(import.meta.dirname, '..');
const H = join(ROOT, 'infra/host');
const MIN = 60_000;

const units = [
  { unit: 'crow-secrets.service', name: 'the secrets loader', mustRun: true },
  { unit: 'crow-slack.service', name: "Crow's Slack app", mustRun: true },
  { unit: 'crow-procure-resume.service', name: 'the runner', mustRun: false },
];
const sock = { unit: 'crow-slack.service', name: 'the socket', grep: 'socket: ', up: 'socket: connected$', down: 'socket: (could not open a connection|Slack asked to reconnect)|Slack app started' };

describe('heartbeat', () => {
  it('checks its config', () => {
    expect(readConfig({ role: 'runner', units, sockets: [sock] }).role).toBe('runner');
    expect(() => readConfig({ role: 'Runner!', units })).toThrow(/role/);
    expect(() => readConfig({ role: 'gofer', units: [] })).toThrow(/units/);
    expect(() => readConfig({ role: 'gofer', units: [{ unit: 'x', name: 'x', mustRun: true }] })).toThrow(/x.service/);
    expect(() => readConfig({ role: 'gofer', units, sockets: [{ ...sock, up: '(' }] })).toThrow();
    for (const f of ['../infra/runner/heartbeat.json']) expect(readConfig(JSON.parse(readFileSync(join(import.meta.dirname, f), 'utf8'))).role).toBe('runner');
  });

  it('names a unit that must run and does not, and one that keeps failing', () => {
    expect(unitProblem(units[1], { ActiveState: 'active', SubState: 'running' })).toBeNull();
    expect(unitProblem(units[1], { ActiveState: 'activating', SubState: 'auto-restart' })).toBe("Crow's Slack app is not running (activating, auto-restart)");
    expect(unitProblem(units[0], { ActiveState: 'failed', SubState: 'failed' })).toBe('the secrets loader is not running (failed)');
    expect(unitProblem(units[2], { ActiveState: 'inactive', SubState: 'dead' })).toBeNull();
    expect(unitProblem(units[2], { ActiveState: 'failed', SubState: 'failed' })).toMatch(/keeps failing/);
  });

  it('reads a socket from the last log line that matches its patterns', () => {
    const t = '2026-12-02T10:00:00.000Z';
    expect(socketDown(sock, [])).toBe(true);
    expect(socketDown(sock, [`${t} Crow's Slack app started for workspace T1, 1 channel(s)`])).toBe(true);
    expect(socketDown(sock, [`${t} Crow's Slack app started for workspace T1, 1 channel(s)`, `${t} socket: connected`])).toBe(false);
    expect(socketDown(sock, [`${t} socket: connected`, `${t} socket: Slack asked to reconnect (refresh_requested)`])).toBe(true);
    expect(socketDown(sock, [`${t} socket: connected`, `${t} socket: Slack asked to reconnect (x)`, `${t} socket: connected`])).toBe(false);
    expect(socketDown(sock, [`${t} socket: connected`, `${t} socket: could not open a connection: fetch failed`])).toBe(true);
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
    expect(r.posts).toEqual(['back: every watched service runs and every socket is connected.']);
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

describe('load-secrets.sh', () => {
  const refs = (dir: string, name: string, text: string) => writeFileSync(join(dir, name), text);
  const manifest = 'vault crow-test\ndir {run}/svc svc\nenv {refs}/a.refs {run}/svc/a.env svc required\nenv {refs}/b.refs {run}/svc/a.env svc optional\ndoc test-key {run}/svc/key.json svc\n';
  const values = { 'op://crow-test/one/credential': 'SEKRIT-one' };
  const docs = { 'test-key': JSON.stringify({ privateKey: mark('k') }) };
  const setup = () => {
    const d = mkdtempSync(join(tmpdir(), 'crow-refs-'));
    refs(d, 'a.refs', '# a comment\nONE=op://crow-test/one/credential\nPLAIN=https://example.test\n');
    refs(d, 'b.refs', 'TWO=op://crow-test/two/credential\n');
    return d;
  };

  it('follows the manifest: appends env lines to one file, writes documents, mode 0400, prints no value', () => {
    const r = loadSecrets(manifest, values, docs, { refs: setup() });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(r.run, 'svc/a.env'), 'utf8')).toBe("ONE='SEKRIT-one'\nPLAIN='https://example.test'\n");
    expect(statSync(join(r.run, 'svc/a.env')).mode & 0o777).toBe(0o400);
    expect(statSync(join(r.run, 'svc/key.json')).mode & 0o777).toBe(0o400);
    expect(statSync(join(r.run, 'svc')).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(r.run, 'svc')).sort()).toEqual(['a.env', 'key.json']);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/SEKRIT|TESTTOKEN/);
    expect(r.stdout).toMatch(/b\.refs: 0 value\(s\) for .*a\.env, 1 optional item\(s\) not in the vault/);
  });

  it('refuses a missing token, a missing item, another vault, a bad manifest and a value it cannot quote', () => {
    const d = setup();
    expect(loadSecrets(manifest, values, docs, { refs: d, token: '' }).stderr).toMatch(/no service-account token/);
    const noItem = loadSecrets(manifest, {}, docs, { refs: d });
    expect(noItem.status).toBe(1);
    expect(noItem.stderr).toMatch(/could not read op:\/\/crow-test\/one\/credential/);
    expect(existsSync(join(noItem.run, 'svc/a.env'))).toBe(false);
    expect(readdirSync(join(noItem.run, 'svc'))).toEqual([]);
    expect(loadSecrets(manifest.replace('vault crow-test', 'vault crow-other'), values, docs, { refs: d }).stderr).toMatch(/names a vault other than crow-other/);
    expect(loadSecrets(`env ${d}/a.refs /x svc required\n`, values, docs).stderr).toMatch(/vault comes first/);
    expect(loadSecrets('vault crow-test\nexec rm -rf /\n', values, docs).stderr).toMatch(/unknown line kind exec/);
    const quoted = loadSecrets(manifest, { 'op://crow-test/one/credential': "SEKRIT'x" }, docs, { refs: d });
    expect(quoted.stderr).toMatch(/holds a quote or a line break/);
    expect(quoted.stderr).not.toMatch(/SEKRIT/);
    expect(loadSecrets(manifest, values, { 'test-key': '["a"]' }, { refs: d }).stderr).toMatch(/test-key is not key.json/);
  });

  it('writes a document as it is for a file line, such as a PEM key', () => {
    const pem = '-----BEGIN TEST KEY-----\nSEKRIT\n-----END TEST KEY-----\n';
    const r = loadSecrets('vault crow-test\ndir {run}/svc svc\nfile app-pem {run}/svc/app.pem svc\n', {}, { 'app-pem': pem });
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(r.run, 'svc/app.pem'), 'utf8')).toBe(pem);
    expect(statSync(join(r.run, 'svc/app.pem')).mode & 0o777).toBe(0o400);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/SEKRIT/);
    expect(loadSecrets('vault crow-test\nfile app-pem /nowhere/x svc\n', {}, { 'app-pem': '' }).status).toBe(1);
  });
});

describe('the base files', () => {
  it('hold no secret and no reference to one', () => {
    const files = ['cloud-init.yaml', 'base.sh', ...readdirSync(join(H, 'systemd')).map((f) => `systemd/${f}`)];
    for (const f of files) expect(readFileSync(join(H, f), 'utf8')).not.toMatch(/op:\/\/|xox[abp]-|xapp-|sk-ant|hooks\.slack\.com\/services\/[A-Z0-9]/);
  });

  it('turn off password and root login and let only SSH in', () => {
    const c = readFileSync(join(H, 'cloud-init.yaml'), 'utf8');
    for (const s of ['ssh_pwauth: false', 'disable_root: true', 'PasswordAuthentication no', 'PermitRootLogin no', '[ufw, default, deny, incoming]', '[ufw, allow, OpenSSH]']) expect(c).toContain(s);
  });
});
