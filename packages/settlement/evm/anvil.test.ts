import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { anvilAvailable } from './world.js';

const OWNER = `
  const { spawnAnvil } = await import(${JSON.stringify(new URL('./anvil.ts', import.meta.url).href)});
  console.log(spawnAnvil(['--host', '127.0.0.1', '--port', '0', '--silent']).pid);
  process.on('SIGUSR2', () => process.exit(0));
`;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(!anvilAvailable())('anvil stops with the process that started it', () => {
  it.each([
    ['is force-killed', 'SIGKILL'],
    ['is terminated', 'SIGTERM'],
    ['exits without stopping it', 'SIGUSR2'],
  ] as const)('when that process %s', async (_how, signal) => {
    const owner = spawn(process.execPath, ['--input-type=module', '-e', OWNER], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = once(owner, 'exit');
    const pid = Number(String((await once(owner.stdout, 'data'))[0]));
    try {
      await new Promise((r) => setTimeout(r, 500));
      expect(alive(pid)).toBe(true);
      owner.kill(signal);
      await exited;
      await expect.poll(() => alive(pid), { timeout: 5_000 }).toBe(false);
    } finally {
      owner.kill('SIGKILL');
      if (pid > 0 && alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });
});
