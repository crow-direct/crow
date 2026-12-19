import { spawn, type ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';

const WATCH = `trap '' HUP INT TERM; read -r line; kill -9 "$1"`;

export function spawnAnvil(args: readonly string[], stderr: 'ignore' | 'pipe' = 'ignore'): ChildProcess {
  const anvil = spawn('anvil', [...args], { stdio: ['ignore', 'ignore', stderr] });
  if (anvil.pid === undefined) return anvil;
  const watcher = spawn('/bin/sh', ['-c', WATCH, 'anvil-watcher', String(anvil.pid)], { stdio: ['pipe', 'ignore', 'ignore'] });
  watcher.unref();
  (watcher.stdin as Socket).unref();
  anvil.once('exit', () => watcher.kill('SIGKILL'));
  return anvil;
}
