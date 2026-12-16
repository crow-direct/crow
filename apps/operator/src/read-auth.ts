import { isAddressEqual } from 'viem';
import { parseReadTokenHeader, problem, verifyMessage, type Address, type CommitmentStateView, type Hex32, type HoldbackDomain, type Problem, type ReadToken, type SignerCheck, type Timestamp } from '@holdback/core';

export interface DealParties {
  buyer: Address;
  seller: Address;
  adjudicator: Address;
  fallbackAdjudicator: Address;
  appealAdjudicator: Address;
}

export type Reader = { kind: 'anonymous' } | { kind: 'party' | 'adjudicator'; viewer: Address; token: ReadToken };

export function involvedAdjudicators(p: DealParties, state: Pick<CommitmentStateView, 'escrowState' | 'appealState'> | null): Address[] {
  const out = [p.adjudicator];
  const s = state?.escrowState;
  if (s === 'FallbackJudging' || s === 'Defaulted') out.push(p.fallbackAdjudicator);
  if (s === 'Escalated' || (state && state.appealState !== 'none')) out.push(p.appealAdjudicator);
  return out;
}

export interface ReadCheck {
  domain: HoldbackDomain;
  operator: Address;
  now: Timestamp;
  commitmentId: Hex32;
  parties: DealParties;
  state: Pick<CommitmentStateView, 'escrowState' | 'appealState'> | null;
  contractCheck?: SignerCheck;
}

export async function readerOf(header: string | undefined, c: ReadCheck): Promise<{ ok: true; reader: Reader } | { ok: false; problem: Problem }> {
  if (header === undefined || header === '') return { ok: true, reader: { kind: 'anonymous' } };
  const no = (detail: string) => ({ ok: false as const, problem: problem('unauthorized', detail) });
  const parsed = parseReadTokenHeader(header);
  if (!parsed.ok) return { ok: false, problem: parsed.error };
  const t = parsed.value;
  if (t.commitmentId !== c.commitmentId) return no(`the read token is for ${t.commitmentId}, not ${c.commitmentId}`);
  if (t.audience !== undefined && !isAddressEqual(t.audience, c.operator)) return no(`the read token is for operator ${t.audience}, not this one (${c.operator}); sign one for this operator`);
  if (!(Date.parse(c.now) < Date.parse(t.expiresAt))) return no(`the read token expired at ${t.expiresAt}`);
  const p = c.parties;
  const party = isAddressEqual(t.viewer, p.buyer) || isAddressEqual(t.viewer, p.seller);
  if (!party && !involvedAdjudicators(p, c.state).some((a) => isAddressEqual(a, t.viewer))) return no(`${t.viewer} is not a party or an involved adjudicator of ${c.commitmentId}`);
  const signed = (await verifyMessage(c.domain, t, t.viewer)) || (party && c.contractCheck !== undefined && (await verifyMessage(c.domain, t, t.viewer, c.contractCheck)));
  if (!signed) return no(`the read token signature does not recover to its viewer${party ? ', and no contract at that address accepts it' : ''}`);
  return { ok: true, reader: { kind: party ? 'party' : 'adjudicator', viewer: t.viewer, token: t } };
}
