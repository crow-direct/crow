import { problem, type Problem, type ProblemType } from '@holdback/core';
import { decodeErrorResult, parseAbi, type Abi, type Hex } from 'viem';

export const BY_NAME: Readonly<Record<string, ProblemType>> = {
  WrongStage: 'invalid_state',
  TooEarly: 'invalid_state',
  BadSignature: 'invalid_signature',
  DeadlinePassed: 'deadline_passed',
  MessageExpired: 'deadline_passed',
  Unrepresentable: 'invalid_terms',
  InvalidMessage: 'invalid_terms',
  BadKeyProof: 'invalid_terms',
  DeliveryReturned: 'invalid_terms',
  BadSeed: 'seed_mismatch',
  InsufficientBalance: 'insufficient_funds',
  InsufficientAllowance: 'insufficient_funds',
  AfterPreApprovalExpiry: 'deadline_passed',
  AfterAuthorizationExpiry: 'deadline_passed',
  PaymentAlreadyCollected: 'nonce_reused',
  InvalidSignature: 'invalid_signature',
  NotEnoughGas: 'invalid_state',
  PairingGasBelowFloor: 'invalid_state',
};

export const BEACON_ERRORS = parseAbi(['error InvalidSignature()', 'error NotEnoughGas()', 'error PairingGasBelowFloor()']);

const BY_MESSAGE: Array<[RegExp, ProblemType]> = [
  [/invalid signature/i, 'invalid_signature'],
  [/authorization is used/i, 'nonce_reused'],
  [/expired|not yet valid/i, 'deadline_passed'],
  [/exceeds balance|insufficient/i, 'insufficient_funds'],
];

export function problemFromRevert(abi: Abi, data: Hex | undefined): Problem {
  if (!data || data === '0x') return problem('invalid_state', 'the contract reverted without data');
  let name: string;
  let args: readonly unknown[] = [];
  try {
    const r = decodeErrorResult({ abi: [...abi, ...BEACON_ERRORS], data });
    name = r.errorName;
    args = r.args ?? [];
  } catch {
    return problem('invalid_state', `the contract reverted with unknown error ${data.slice(0, 10)}`);
  }
  const detail = `contract revert ${name}(${args.map((a) => String(a)).join(', ')})`;
  if (name === 'Error') {
    const msg = String(args[0] ?? '');
    const hit = BY_MESSAGE.find(([re]) => re.test(msg));
    return problem(hit ? hit[1] : 'invalid_state', detail);
  }
  return problem(BY_NAME[name] ?? 'invalid_state', detail);
}

export function revertName(abi: Abi, data: Hex | undefined): string | undefined {
  if (!data || data === '0x') return undefined;
  try {
    return decodeErrorResult({ abi: [...abi, ...BEACON_ERRORS], data }).errorName;
  } catch {
    return undefined;
  }
}

const MISSING_BLOCK = /header not found|block not found|unknown block|block at (?:number|hash) "[^"]{1,80}" could not be found/i;

export function missingBlock(e: unknown): boolean {
  const seen = new Set<unknown>();
  const walk = (x: unknown): boolean => {
    if (typeof x === 'string') return MISSING_BLOCK.test(x);
    if (!x || typeof x !== 'object' || seen.has(x)) return false;
    seen.add(x);
    const o = x as Record<string, unknown>;
    if ([o['message'], o['details'], o['shortMessage']].some((m) => typeof m === 'string' && MISSING_BLOCK.test(m))) return true;
    return [o['cause'], o['data'], o['error']].some((v) => v !== null && typeof v === 'object' && walk(v));
  };
  return walk(e);
}

export function revertData(e: unknown): Hex | undefined {
  const seen = new Set<unknown>();
  const walk = (x: unknown): Hex | undefined => {
    if (!x || typeof x !== 'object' || seen.has(x)) return undefined;
    seen.add(x);
    const o = x as Record<string, unknown>;
    for (const k of ['data', 'raw']) {
      const v = o[k];
      if (typeof v === 'string' && /^0x[0-9a-fA-F]*$/.test(v)) return v as Hex;
      if (v && typeof v === 'object') {
        const inner = walk(v);
        if (inner) return inner;
      }
    }
    return walk(o['cause']) ?? walk(o['error']);
  };
  return walk(e);
}

const TRANSPORT_NAMES = new Set(['HttpRequestError', 'TimeoutError', 'BlockNotFoundError', 'ResourceNotFoundRpcError', 'ResourceUnavailableRpcError', 'LimitExceededRpcError', 'SocketClosedError', 'WebSocketRequestError', 'TransactionNotFoundError', 'TransactionReceiptNotFoundError']);
const TRANSPORT_CODES = new Set([-32001, -32002, -32005, 429]);
const TRANSPORT_TEXT = /header not found|block not found|unknown block|requested resource not found|resource unavailable|missing trie node|\btimed out\b|\btimeout\b|took too long to respond|too many requests|rate.?limit|status:?\s*(429|5\d\d)\b|service unavailable|bad gateway|gateway time|fetch failed|socket hang up|network ?error|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND/i;
const ANSWERED = /execution reverted|revert|out of gas|invalid opcode|stack (under|over)flow/i;

export function transportFailed(e: unknown): boolean {
  const seen = new Set<unknown>();
  let transport = false;
  const walk = (x: unknown): boolean => {
    if (!x || typeof x !== 'object' || seen.has(x)) return true;
    seen.add(x);
    const o = x as Record<string, unknown>;
    const texts = [o['message'], o['details'], o['shortMessage']].filter((m): m is string => typeof m === 'string');
    if (o['name'] === 'ExecutionRevertedError' || o['name'] === 'ContractFunctionRevertedError' || o['code'] === 3 || texts.some((m) => ANSWERED.test(m))) return false;
    const status = o['status'];
    if (TRANSPORT_NAMES.has(String(o['name'])) || TRANSPORT_CODES.has(Number(o['code'])) || (typeof status === 'number' && (status === 429 || status >= 500)) || texts.some((m) => TRANSPORT_TEXT.test(m))) transport = true;
    return [o['cause'], o['error']].every((v) => walk(v));
  };
  return walk(e) && (transport || missingBlock(e));
}
