import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { encodeFunctionData, decodeErrorResult, keccak256, stringToBytes, type Hex } from 'viem';
import { signTypedData } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SIGNED_VERDICT_DOMAIN, signedVerdictTypes, signVerdict, signVerdictAcceptance, signVerdictRead, signVerdictTerms, signVerdictWork, verdictId, type AdjudicatorAcceptance, type Decision, type Hex32, type Verdict } from '@holdback/core';
import { acceptanceView, agreeView, decisionView, deliveryView, earlyAcceptView, releasedKey, termsView } from '../../../packages/settlement/evm/encode.ts';
import { EvmSettlement } from '../../../packages/settlement/evm/evm-settlement.ts';
import { must } from '../../../packages/settlement/evm/gas.ts';
import { EvmDeal, evmCast, evmGenesis, type TestActor } from '../../../packages/settlement/evm/testing.ts';
import { anvilAvailable, EvmWorld } from '../../../packages/settlement/evm/world.ts';

const root = join(import.meta.dirname, '..', '..', '..');
const ready = anvilAvailable() && existsSync(join(root, 'contracts/out/HoldbackRules.sol/HoldbackRules.json'));
const START = '2026-01-01T00:00:00Z';
const h = (s: string): Hex32 => keccak256(stringToBytes(s));

describe.skipIf(!ready)(`a signed verdict's signatures against the phase-one contracts (ADR-0074)${ready ? '' : ' (SKIPPED: needs anvil on PATH and forge build output in contracts/out)'}`, () => {
  let world: EvmWorld;
  beforeAll(async () => {
    world = await EvmWorld.start(root);
  }, 60_000);
  afterAll(async () => {
    await world?.stop();
  });

  it('no verdict signature moves a deal, at any step, and the deal then settles on the real ones', async () => {
    const cast = evmCast();
    const { genesis, club } = await evmGenesis({ cast, token: world.deployment.token.toLowerCase(), chainId: world.chainId, rules: world.deployment.rules, start: START, buyer: 100_000_000_000n });
    const chain = await EvmSettlement.create(world, genesis, Object.values(cast).map((a) => a.address));
    const d = new EvmDeal(chain, cast, club, 'verdict-cross-over');
    const outcome = async (functionName: string, args: unknown[]): Promise<string> => {
      const data = encodeFunctionData({ abi: world.abis.rules, functionName, args } as Parameters<typeof encodeFunctionData>[0]);
      try {
        await world.publicClient.call({ account: cast.operator.address, to: world.deployment.rules, data });
        return 'taken';
      } catch (e) {
        const raw = /0x[0-9a-f]{8,}/.exec(String((e as { walk?: (f: (x: unknown) => boolean) => { data?: unknown } }).walk?.((x) => typeof (x as { data?: unknown }).data === 'string')?.data ?? ''))?.[0] as Hex | undefined;
        return raw ? decodeErrorResult({ abi: world.abis.rules, data: raw }).errorName : `unreadable: ${String(e).slice(0, 200)}`;
      }
    };

    const signatures = async (by: TestActor, id: Hex32, about: { seed: Hex32; record: Hex32; at: string }): Promise<Array<[string, Hex]>> => {
      const verdict: Omit<Verdict, 'signature'> = { termsId: id, acceptanceId: id, workId: id, adjudicator: by.address, attempt: 1, attempts: 1, outcome: 'accept', seed: about.seed, recordHash: about.record, decidedAt: about.at };
      const holdback = { ...SIGNED_VERDICT_DOMAIN, name: 'Holdback', version: '0.8', chainId: world.chainId, verifyingContract: world.deployment.rules } as const;
      const message = { ...verdict, decidedAt: BigInt(Date.parse(about.at) / 1000) };
      return [
        ['Verdict', (await signVerdict(by.key, verdict)).signature],
        ["Verdict that names another verdict's digest", (await signVerdict(by.key, { ...verdict, termsId: verdictId(verdict) })).signature],
        ['VerdictAcceptance', (await signVerdictAcceptance(by.key, { termsId: id, adjudicator: by.address, seedCommitment: keccak256(about.seed), workEncryptionPublicKey: 'a', panelSize: 3, minFamilies: 2, acceptedAt: about.at })).signature],
        ['VerdictWork', (await signVerdictWork(by.key, { termsId: id, acceptanceId: id, seller: by.address, workSha256: `sha256:${'d'.repeat(64)}`, mime: 'text/csv' })).signature],
        ['VerdictRead', (await signVerdictRead(by.key, { viewer: by.address, termsId: id, expiresAt: about.at })).signature],
        ['VerdictTerms', await signVerdictTerms(by.key, { buyer: by.address, seller: by.address, adjudicator: by.address, policyHash: id, registryHash: id, attempts: 1, workBy: about.at, buyerEncryptionPublicKey: 'a', sellerEncryptionPublicKey: 'a', nonce: id, prunedTerms: { deliverableHash: id, acceptanceHash: id } })],
        ["Verdict under the deals' own domain", await signTypedData({ privateKey: by.key, domain: holdback, types: signedVerdictTypes, primaryType: 'Verdict', message })],
      ];
    };
    const refusedAll = async (by: TestActor, call: (signature: Hex) => Promise<string>) => {
      const at = chain.now();
      const got = await Promise.all((await signatures(by, d.id, { seed: d.seed, record: h('record'), at })).map(async ([name, s]) => [name, await call(s)]));
      expect(got.map(([, r]) => r)).toEqual(got.map(() => 'BadSignature'));
    };

    await must(chain, cast, d.offer());
    await must(chain, cast, d.accept());
    const logged = (type: string) => chain.log().find((e) => e.commitmentId === d.id && e.type === type)!.payload;
    const sellerSignature = logged('commitment.offered')['sellerSignature'] as Hex;
    const accepted = logged('adjudicator.accepted')['acceptance'] as AdjudicatorAcceptance;
    const af = await d.agreeAndFund();
    if (af.kind !== 'agree_and_fund') throw new Error('unreachable');
    const fund = (o: { seller?: Hex; judge?: Hex; buyer?: Hex }) =>
      outcome('agreeAndFund', [termsView(d.terms), o.seller ?? sellerSignature, acceptanceView({ ...accepted, ...(o.judge ? { signature: o.judge } : {}) }), agreeView({ ...af.agree, ...(o.buyer ? { signature: o.buyer } : {}) }), { signature: af.funding.signature }]);
    expect(await fund({})).toBe('taken');
    await refusedAll(cast.seller, (seller) => fund({ seller }));
    await refusedAll(cast.primary, (judge) => fund({ judge }));
    await refusedAll(cast.buyer, (buyer) => fund({ buyer }));
    await must(chain, cast, Promise.resolve(af));

    const delivering = await d.deliver();
    const delivery = d.delivery!;
    const deliver = (signature: Hex) => outcome('deliver', [termsView(d.terms), deliveryView(delivery), signature]);
    expect(await deliver(delivery.signature as Hex)).toBe('taken');
    await refusedAll(cast.seller, deliver);
    await must(chain, cast, Promise.resolve(delivering));

    for (const real of ['accept', 'reject', 'escalate'] as const) {
      const made = await d.decide('primary', real);
      const message = (made as { message: Decision }).message;
      const decide = (signature: Hex) => outcome('decide', [termsView(d.terms), decisionView({ ...message, signature }), deliveryView(delivery), delivery.signature]);
      expect(await decide(message.signature as Hex)).toBe('taken');
      await refusedAll(cast.primary, decide);
    }
    const early = await d.earlyAccept();
    const take = (early as Extract<typeof early, { kind: 'early_accept' }>).message;
    const accept = (signature: Hex) => outcome('earlyAccept', [termsView(d.terms), earlyAcceptView({ ...take, signature }), deliveryView(delivery), delivery.signature, releasedKey(delivery, cast.buyer.address)]);
    expect(await accept(take.signature as Hex)).toBe('taken');
    await refusedAll(cast.buyer, accept);

    await must(chain, cast, d.decide('primary', 'reject'));
    expect((await chain.state(d.id))?.escrowState).toBe('Refunded');
  }, 60_000);
});
