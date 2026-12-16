import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { freePort, PINNED_PORTS } from './setup-sample-api.ts';

const held: Server[] = [];
afterEach(async () => {
  for (const s of held.splice(0)) await new Promise<void>((resolve) => s.close(() => resolve()));
});
async function hold(port: number): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  held.push(server);
  return (server.address() as AddressInfo).port;
}

describe('freePort: the port a seller folder pins for its work API (crow#1184)', () => {
  it('never picks a port the operating system hands out on its own, so no other program is given it before the work API binds it', async () => {
    for (let i = 0; i < 25; i += 1) {
      const port = await freePort();
      expect(port).toBeGreaterThanOrEqual(PINNED_PORTS.first);
      expect(port).toBeLessThanOrEqual(PINNED_PORTS.last);
    }
  });

  it('skips a port another program holds and takes the next free one', async () => {
    const taken = await hold(await freePort());
    const free = await freePort();
    const picks = [taken, taken, free];
    expect(await freePort(() => picks.shift()!)).toBe(free);
  });

  it('gives up with the range named when every try is taken', async () => {
    const taken = await hold(await freePort());
    await expect(freePort(() => taken)).rejects.toThrow(`no free port from ${PINNED_PORTS.first} to ${PINNED_PORTS.last} on the loopback address after ${PINNED_PORTS.tries} tries`);
  });
});
