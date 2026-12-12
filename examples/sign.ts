import { readFileSync } from 'node:fs';
import type { Hex } from 'viem';
import { pinnedAgent } from './pinned-agent.ts';
import { commitmentIdOf, openOwnEnvelope, Refusal, verifyPrepared, type Intent } from './verify.ts';

const [preparedFile, intentFile] = process.argv.slice(2);
const prepared = JSON.parse(readFileSync(preparedFile!, 'utf8'));
const given = JSON.parse(readFileSync(intentFile!, 'utf8'));
const operators = (process.env['HOLDBACK_OPERATORS'] ?? 'http://127.0.0.1:8787,http://127.0.0.1:8788').split(',');
const enc = Buffer.from(process.env['HOLDBACK_ENCRYPTION_KEY'] ?? '', 'base64url');
const agent = await pinnedAgent(operators, process.env['HOLDBACK_KEY'] as Hex, enc.length === 32 ? enc : new Uint8Array(32));
const me = agent.address;
const kind = prepared.kind as Intent['kind'];
try {
  let opened: Hex | undefined;
  if (kind === 'early-accept') {
    if (!given.delivery) throw new Refusal('refusing to sign: the early-accept intent needs "delivery", the signed delivery body the seller handed you, so you can open your envelope first');
    opened = (await openOwnEnvelope(await agent.envelopeMaterial(given.terms, given.delivery))).deliveryHash;
  }
  const intent: Intent =
    kind === 'offer'
      ? { kind, request: given, registration: await agent.registration(given.adjudicators.primary), rulebookHash: await agent.rulebookHash(given.clubId) }
      : kind === 'agree-and-fund'
        ? await (async () => {
            const schedule = await agent.operatorFeeSchedule();
            if (schedule && !given.operatorFeeNonce) throw new Refusal('refusing to sign: these operators charge an operator fee (fees.operator); pick "operatorFeeNonce" (32 random bytes), send it with the prepare request, and put it in the intent');
            return { kind, terms: given.terms, me, encryptionPublicKey: agent.encryptionPublicKey, maxTotal: BigInt(given.maxTotal), agreeNonce: given.agreeNonce, fundingNonce: given.fundingNonce, ...(given.expectedPrice ? { expectedPrice: given.expectedPrice } : {}), ...(given.expectedCommitmentId ? { expectedCommitmentId: given.expectedCommitmentId } : {}), ...(schedule ? { operatorFee: { schedule, nonce: given.operatorFeeNonce } } : {}) } as Intent;
          })()
        : kind === 'appeal'
          ? { kind, terms: given.terms, me, appealBondRateBps: (await agent.club(given.terms.clubId)).rulebook.appealBondRateBps, ...(given.grounds ? { grounds: given.grounds } : {}) }
          : kind === 'settlement'
            ? { kind, terms: given.terms, payouts: given.payouts, releaseKey: given.releaseKey, deliveryHash: given.deliveryHash ?? null, nonce: given.nonce, ...(given.delivery ? { delivery: given.delivery } : {}), ...(given.afterReject === undefined ? {} : { afterReject: given.afterReject === true }) }
            : kind === 'early-accept'
              ? { kind, terms: given.terms, nonce: given.nonce, deliveryHash: opened!, ...(given.afterReject === undefined ? {} : { afterReject: given.afterReject === true }) }
              : (() => { throw new Refusal(`sign.ts does not sign ${kind}; deliveries are sealed and signed by seal.ts`); })();
  const { body, toSign } = verifyPrepared(prepared, intent, me, agent.domain, await agent.settlementNow());
  if (intent.kind === 'settlement' && intent.releaseKey && String(given.terms.seller).toLowerCase() === me.toLowerCase() && (await agent.trusted(`/v1/commitments/${commitmentIdOf(given.terms)}`, (x) => x.escrowState)) === 'Held') {
    console.error("warning: from deliverBy anyone may reclaim this hold, and this settlement shows the buyer's key to everyone when it is sent. If a reclaim lands first, the buyer has the key and the whole refund, and you get nothing. Sign only for a buyer you trust with that, or send it through a private relay.");
  }
  for (const s of toSign) {
    const keys = s.slot.split('.');
    keys.slice(0, -1).reduce((o: Record<string, any>, k) => o[k], body)[keys.at(-1)!] = await agent.account.signTypedData(s.typed); // eslint-disable-line @typescript-eslint/no-explicit-any
  }
  console.log(JSON.stringify(body));
} catch (e) {
  console.error((e as Error).message);
  process.exit(3);
}
