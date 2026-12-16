export const MAINNET_CHAIN_IDS: readonly number[] = Object.freeze([
  1,
  10,
  25,
  56,
  100,
  130,
  137,
  250,
  324,
  1101,
  5000,
  8453,
  34443,
  42161,
  42170,
  42220,
  43114,
  59144,
  81457,
  534352,
  7777777,
]);

export interface TestChain {
  readonly name: string;
  readonly blockMs: number;
  readonly explorer: string;
}

export const TEST_CHAINS: Readonly<Record<number, TestChain>> = Object.freeze({
  84532: Object.freeze({ name: 'Base Sepolia', blockMs: 200, explorer: 'https://sepolia.basescan.org' }),
  11155111: Object.freeze({ name: 'Ethereum Sepolia', blockMs: 12_000, explorer: 'https://sepolia.etherscan.io' }),
});
