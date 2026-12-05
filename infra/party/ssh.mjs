import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const KEY = join(homedir(), '.ssh', 'crow-party');
export const STATE = join(homedir(), '.local', 'state', 'crow-party');
export const knownHostsFor = (run) => join(STATE, `known_hosts-${run}`);

export function sshArgs({ ip, run, key = KEY, user = 'party' }) {
  return [
    '-i', key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8',
    '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${knownHostsFor(run)}`,
    '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'SendEnv=-*',
    `${user}@${ip}`,
  ];
}

export function ssh(target, command, { input, timeoutMs = 600_000, spawn = spawnSync } = {}) {
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const r = spawn('ssh', [...sshArgs(target), ...command], { input, encoding: 'utf8', timeout: timeoutMs, stdio: ['pipe', 'pipe', 'pipe'] });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export function forgetHost(run) {
  rmSync(knownHostsFor(run), { force: true });
}
