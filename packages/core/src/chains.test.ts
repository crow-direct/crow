import { describe, expect, it } from 'vitest';
import { MAINNET_CHAIN_IDS, TEST_CHAINS } from './index.js';

describe('the mainnet chain IDs every guard refuses (hard rule: no real money)', () => {
  it('lists 21 mainnets, each once, in ascending order', () => {
    expect(MAINNET_CHAIN_IDS).toHaveLength(21);
    expect(new Set(MAINNET_CHAIN_IDS).size).toBe(21);
    expect([...MAINNET_CHAIN_IDS].sort((a, b) => a - b)).toEqual([...MAINNET_CHAIN_IDS]);
  });

  it('names Ethereum, Base and the chains only the longest of the three old lists had (Gnosis, Celo, Blast)', () => {
    for (const id of [1, 8453, 100, 42220, 81457]) expect(MAINNET_CHAIN_IDS).toContain(id);
  });

  it('names no local chain and no testnet the operator starts on', () => {
    for (const id of [31337, 1337, 11155111, 17000, 84532, 421614, 11155420, 80002]) expect(MAINNET_CHAIN_IDS).not.toContain(id);
  });

  it('cannot be changed by code that imports it', () => {
    expect(Object.isFrozen(MAINNET_CHAIN_IDS)).toBe(true);
  });
});

describe('the test chains Crow runs on', () => {
  it('are Base Sepolia and Ethereum Sepolia, each with its block time, and no mainnet', () => {
    expect(Object.entries(TEST_CHAINS).map(([id, c]) => [Number(id), c.name, c.blockMs])).toEqual([[84532, 'Base Sepolia', 200], [11155111, 'Ethereum Sepolia', 12_000]]);
    for (const id of Object.keys(TEST_CHAINS)) expect(MAINNET_CHAIN_IDS).not.toContain(Number(id));
    expect(Object.isFrozen(TEST_CHAINS)).toBe(true);
  });
});
