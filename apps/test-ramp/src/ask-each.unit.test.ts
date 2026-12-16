import { expect, it } from 'vitest';
import { askEach } from '../../../vault/client/ask-each.ts';

const OPS = ['https://one.test', 'https://two.test'];
const run = (answers: Record<string, boolean>, works: string, start = 0) => {
  const asked: string[] = [];
  const ask = async (api: string) => { asked.push(api); return { ok: answers[api]!, said: '409 no' }; };
  return askEach(OPS, ask, async () => asked.includes(works), { start, looks: 2, pauseMs: 1 }).then((r) => ({ ...r, asked }));
};

it('neutrality.operator-says-yes-and-does-nothing, in the buyer tool: only the chain says that a payment was sent', async () => {
  expect(await run({ [OPS[0]!]: true, [OPS[1]!]: true }, OPS[1]!)).toMatchObject({ moved: true, asked: OPS });
  expect(await run({ [OPS[0]!]: true, [OPS[1]!]: true }, 'nobody')).toEqual({ moved: false, asked: OPS, said: OPS.map((o) => `${new URL(o).host} said it sent the payment, but the chain does not show it`) });
});

it('stops at the operator that moved the chain, and starts where it is told', async () => {
  expect(await run({ [OPS[0]!]: true, [OPS[1]!]: true }, OPS[0]!)).toMatchObject({ moved: true, asked: [OPS[0]] });
  expect(await run({ [OPS[0]!]: false, [OPS[1]!]: true }, 'nobody', 1)).toMatchObject({ asked: [OPS[1], OPS[0]] });
});

it('an answer lost on the way still counts when the chain moved', async () => {
  expect(await askEach(OPS, async () => { throw new Error('timeout'); }, async () => true, { start: 0 })).toEqual({ moved: true, said: [] });
});
