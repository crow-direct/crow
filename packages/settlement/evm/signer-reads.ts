import { contractSignerRule, ERC1271_MAGIC, type SignerCheck } from '@holdback/core';
import { concat, encodeFunctionData, getAddress, keccak256, pad, parseAbi, stringToBytes, toHex, type Address, type Hex, type PublicClient } from 'viem';

const ERC1271 = parseAbi(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);
const YES_WORD = `${ERC1271_MAGIC}${'0'.repeat(56)}`;
const EXECUTION = /execution reverted|revert|out of gas|outofgas|invalid opcode|invalidfeopcode|opcodenotfound|invalid ?jump|stack ?(under|over)flow|max call depth|calltoodeep|return ?data out of bounds|outofoffset|EVM error/i;

const RULES_CODE_AT: Address = getAddress(`0x${keccak256(stringToBytes('holdback.signer-read.rules-code-stale-test')).slice(-40)}`);
const RULES_CHECKER: Hex = concat([
  '0x3332141560305760203603806020600037602060008260006000355afa3d6020111516602a57600080fd5b60206000f3',
  '0x5b3660006000376000600036600073',
  RULES_CODE_AT,
  '0x5af43d600060003e6062573d6000fd5b3d6000f3',
]);

const CHECK_GAS = 3_000_000n;
const CHECK_BALANCE = toHex(10n ** 24n);

export function executionFailed(e: unknown): boolean {
  const seen = new Set<unknown>();
  for (let x: unknown = e; x && typeof x === 'object' && !seen.has(x); x = (x as { cause?: unknown }).cause) {
    seen.add(x);
    const o = x as { name?: string; details?: unknown; shortMessage?: unknown; code?: unknown };
    if (o.name === 'ExecutionRevertedError' || o.name === 'ContractFunctionRevertedError') return true;
    if (o.code === 3) return true;
    if ([o.details, o.shortMessage].some((m) => typeof m === 'string' && EXECUTION.test(m))) return true;
  }
  return false;
}

export interface CheckCall {
  from: Address;
  to: Address;
  data: Hex;
  gas: bigint;
  gasPrice: bigint;
  overrides: ReadonlyArray<{ address: Address; code?: Hex; balance?: Hex }>;
}

export interface ReadAt {
  blockNumber?: bigint | (() => Promise<bigint>);
  call?: (tx: CheckCall) => Promise<Hex>;
}

export interface CheckContext {
  rules: Address;
  from: Address;
  gasPrice(): Promise<bigint>;
  plannedCode?(address: Address, signature: Hex): Promise<Hex | undefined>;
}

export function chainSignerCheck(client: PublicClient, ctx: CheckContext, at: ReadAt = {}): SignerCheck {
  let pinned: Promise<{ blockNumber?: bigint }> | undefined;
  const block = () => (pinned ??= typeof at.blockNumber === 'function' ? at.blockNumber().then((blockNumber) => ({ blockNumber })) : Promise.resolve(at.blockNumber !== undefined ? { blockNumber: at.blockNumber } : {}));
  let rulesCode: Promise<Hex> | undefined;
  const realRules = () => {
    rulesCode ??= block().then(async (b) => {
      const c = (await client.getCode({ address: ctx.rules, ...b })) ?? '0x';
      if (c === '0x') throw new Error(`the rules contract ${ctx.rules} has no code`);
      return c;
    });
    rulesCode.catch(() => (rulesCode = undefined));
    return rulesCode;
  };
  return contractSignerRule({
    code: async (address) => (await client.getCode({ address, ...(await block()) })) ?? '0x',
    isValidSignature: async (address, digest, signature, code?: Hex) => {
      const ask = encodeFunctionData({ abi: ERC1271, functionName: 'isValidSignature', args: [digest, signature] });
      const tx: CheckCall = {
        from: ctx.from,
        to: ctx.rules,
        data: concat([pad(address), ask]),
        gas: CHECK_GAS,
        gasPrice: await ctx.gasPrice(),
        overrides: [{ address: ctx.rules, code: RULES_CHECKER }, { address: RULES_CODE_AT, code: await realRules() }, { address: ctx.from, balance: CHECK_BALANCE }, ...(code ? [{ address, code }] : [])],
      };
      try {
        const answer = at.call
          ? await at.call(tx)
          :
            (
              // eslint-disable-next-line no-restricted-syntax -- the block comes from block() below: the transaction's own, or the node's newest (T-232)
              await client.call({
                account: tx.from,
                to: tx.to,
                data: tx.data,
                gas: tx.gas,
                gasPrice: tx.gasPrice,
                ...(await block()),
                stateOverride: tx.overrides.map((o) => ({ address: o.address, ...(o.code ? { code: o.code } : {}), ...(o.balance ? { balance: BigInt(o.balance) } : {}) })),
              })
            ).data;
        return (answer ?? '0x').slice(0, 66).toLowerCase() === YES_WORD;
      } catch (e) {
        if (executionFailed(e)) return false;
        throw e;
      }
    },
    ...(ctx.plannedCode ? { plannedCode: (address: Address, signature: Hex) => ctx.plannedCode!(address, signature) } : {}),
  });
}

export function rawCheckCall(tx: CheckCall): [Record<string, string>, Record<string, Record<string, string>>] {
  const overrides: Record<string, Record<string, string>> = {};
  for (const o of tx.overrides) overrides[o.address] = { ...(overrides[o.address] ?? {}), ...(o.code ? { code: o.code } : {}), ...(o.balance ? { balance: o.balance } : {}) };
  return [{ from: tx.from, to: tx.to, data: tx.data, gas: toHex(tx.gas), gasPrice: toHex(tx.gasPrice) }, overrides];
}
