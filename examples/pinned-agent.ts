import type { Hex } from 'viem';
import { Agent } from './agent.ts';
import { UNPINNED_HINT } from './release.ts';
import { checkServedSettlement, jcs, knownPins, Refusal } from './verify.ts';

export async function pinnedAgent(operators: string[], privateKey: Hex, encryptionSecretKey: Uint8Array): Promise<Agent> {
  const boot = new Agent(operators, privateKey, encryptionSecretKey);
  const served = await boot.trusted('/.well-known/holdback.json', (x) => ({ domain: x.domain, settlement: x.settlement ?? null }));
  const exact = (d: unknown) => jcs({ ...(d as object), verifyingContract: String((d as { verifyingContract?: unknown })?.verifyingContract).toLowerCase() });
  const pins = knownPins();
  const pin = pins.find((p) => exact(p.domain) === exact(served.domain));
  if (!pin) throw new Refusal(`refusing to sign: the operators serve EIP-712 domain ${String(jcs(served.domain ?? null)).replace(/[^\x20-\x7e]/g, '?').slice(0, 300)}, not one pinned in verify.ts. ${UNPINNED_HINT}`);
  checkServedSettlement(pin, served.settlement);
  return new Agent(operators, privateKey, encryptionSecretKey, pin.domain, pin.chain);
}
