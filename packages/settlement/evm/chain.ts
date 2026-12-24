import type { Delivery, Hex32 } from '@holdback/core';
import type { Abi, Address, Hex, Log, PublicClient } from 'viem';
import type { Submission } from '../src/interface.js';
import type { CheckCall } from './signer-reads.js';

export interface Deployment {
  token: Address;
  escrow: Address;
  erc3009Collector: Address;
  multicall: Address;
  rules: Address;
  beacon: Address;
  fromBlock: bigint;
}

export interface Abis {
  rules: Abi;
  token: Abi;
  escrow: Abi;
  multicall: Abi;
  collector: Abi;
}

export interface Mined {
  hash: Hex;
  from: Address;
  status: 'success' | 'reverted';
  gasUsed: bigint;
  blockNumber: bigint;
  timestamp: number;
  logs: readonly Log[];
}

export class RelayRefused extends Error {}

export interface SentTx {
  nonce: number;
  gas: string;
  max: string;
  tip: string;
  hashes: Hex[];
}

export class NotMined extends Error {
  constructor(message: string, readonly sent?: SentTx) {
    super(message);
  }
}

export interface RelayNote {
  commitmentId: Hex32;
  call: string;
  via: string;
  submission: Submission;
  idempotencyKey?: string;
  body?: Hex32;
  delivery?: Delivery;
  feePaid?: string;
}

export interface LaneRow {
  lane: number;
  from: Address;
  nonce: number;
  hashes: Hex[];
  raw: Hex;
  sentAt: number;
  note?: RelayNote;
}

export interface FinalBlock {
  number: bigint;
  hash: Hex;
  timestamp: number;
}

export interface EvmChain {
  readonly chainId: number;
  readonly deployment: Deployment;
  readonly abis: Abis;
  readonly publicClient: PublicClient;
  readonly clock: 'scenario' | 'wall';
  readonly blockMs?: number;
  clockSkewMs?(): number;
  senderFor(lane: string): Address;
  readonly expiryMargin: bigint;
  readonly beaconMarginSec: number;
  readonly appliesCure?: boolean;
  readonly appliesCancel?: boolean;
  readonly tokenDomain: { name: string; version: string };
  simulate(tx: { from: Address; to: Address; data: Hex; overrides?: ReadonlyArray<{ address: Address; code: Hex }> }, at?: number): Promise<void>;
  callAt?(tx: CheckCall, at: number): Promise<Hex>;
  gasPrice?(): Promise<bigint>;
  send(tx: { key?: Hex; lane?: string; to: Address; data: Hex; value?: bigint; note?: RelayNote; gasCap?: bigint; gasMarginPct?: number; onBroadcast?: () => void; waitMs?: number; prior?: SentTx }, at?: number): Promise<Mined>;
  inFlight?(): readonly LaneRow[];
  rowOf?(hash: string): LaneRow | undefined;
  openRows?(): readonly LaneRow[];
  resume?(row: LaneRow): Promise<Mined | null>;
  release?(hashes: readonly string[]): Promise<void>;
  floor?(): bigint;
  saw?(block: bigint): void;
  rewritten?(head?: bigint): void;
  finalBlock?(): Promise<FinalBlock | null>;
  readonly nodes?: readonly PublicClient[];
  newest?(head?: 'now' | 'cached'): Promise<bigint>;
  pinned?<T>(read: (block: bigint) => Promise<T>, again?: (e: unknown) => boolean, head?: 'now' | 'cached'): Promise<T>;
}
