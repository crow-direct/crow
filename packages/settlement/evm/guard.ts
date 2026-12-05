import { MAINNET_CHAIN_IDS } from '@holdback/core';

export { MAINNET_CHAIN_IDS };

export function assertSafeChain(chainId: number | bigint): void {
  const id = Number(chainId);
  if (MAINNET_CHAIN_IDS.includes(id)) throw new RangeError(`the EVM settlement adapter refuses mainnet chain id ${id} (hard rule: no real money)`);
}

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function assertLocalRpc(url: string): void {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new RangeError(`${url} is not a URL`);
  }
  if (!LOCAL_HOSTS.has(host)) throw new RangeError(`${url} is not a local RPC; kind local runs against anvil on this machine only`);
}
