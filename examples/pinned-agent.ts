import type { Hex } from 'viem';
import { Agent } from './agent.ts';
import { UNPINNED_HINT } from './release.ts';
import { checkServedSettlement, domainKey, knownPins, Refusal, servedDomain } from './verify.ts';

export async function pinnedAgent(operators: string[], privateKey: Hex, encryptionSecretKey: Uint8Array): Promise<Agent> {
  const boot = new Agent(operators, privateKey, encryptionSecretKey);
  const served = await boot.trusted('/.well-known/holdback.json', (x) => ({ domain: x.domain, settlement: x.settlement ?? null }));
  const pins = knownPins();
  const pin = pins.find((p) => domainKey(p.domain) === domainKey(served.domain));
  if (!pin) throw new Refusal(`refusing to sign: the operators serve ${servedDomain(served.domain, pins)}, not one pinned in verify.ts. ${UNPINNED_HINT}`);
  checkServedSettlement(pin, served.settlement);
  return new Agent(operators, privateKey, encryptionSecretKey, pin.domain, pin.chain);
}
