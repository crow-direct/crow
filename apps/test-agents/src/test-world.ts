import { MemoryStorage, PublicWorld, type PublicWorldOptions } from '@holdback/demo-cloud';
import { serveTwoOrigins } from '../../../examples/two-origins.ts';

export interface TestWorld {
  urls: [string, string];
  world: PublicWorld;
  close(): Promise<void>;
}

export async function serveWorld(o: Partial<PublicWorldOptions> = {}): Promise<TestWorld> {
  const world = await PublicWorld.open({ storage: new MemoryStorage(), env: { OPERATOR_FEE_BPS: '1', OPERATOR_FEE_MIN: '10000' }, faucetPerClient: 1000, ...o });
  const { urls, close } = await serveTwoOrigins(world, { tickMs: 50 });
  return { urls, world, close };
}
