import * as viemMain from 'viem';
import * as viemAccounts from 'viem/accounts';
import * as agent from '../../../examples/agent.ts';
import * as signer from '../../../examples/buyer-signer.ts';
import * as dealFilesModule from '../../../examples/deal-files.ts';
import * as dealRecord from '../../../examples/deal-record.ts';
import * as verifyModule from '../../../examples/verify.ts';
import * as chainsModule from '../../../packages/core/src/chains.ts';
import * as encodeModule from '../../../packages/settlement/evm/encode.ts';
import abis from './abis.json' with { type: 'json' };

export type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const table = abis as Record<string, J[]>;

export const viem = async (): Promise<J> => ({ ...viemMain, accounts: viemAccounts });
export const buyerSigner = async (): Promise<J> => signer;
export const agentModule = async (): Promise<J> => agent;
export const verify = async (): Promise<J> => verifyModule;
export const encode = async (): Promise<J> => encodeModule;
export const chains = async (): Promise<J> => chainsModule;
export const dealFiles = async (): Promise<J> => dealFilesModule;
export const dealRecordModule = async (): Promise<J> => dealRecord;

export function crestAbi(name: string): J[] {
  const abi = table[name];
  if (!abi) throw new Error(`${name}'s ABI is not in this bundle`);
  return abi;
}

export function fundingErrors(): J[] {
  const seen = new Set<string>();
  const out: J[] = [];
  for (const abi of Object.values(table)) {
    for (const e of abi) {
      if (e.type !== 'error') continue;
      const sig = `${e.name}(${e.inputs.map((i: J) => i.type).join(',')})`;
      if (!seen.has(sig)) {
        seen.add(sig);
        out.push(e);
      }
    }
  }
  return out;
}
