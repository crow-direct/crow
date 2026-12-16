import type { MimeType, Sha256 } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import type { PreDecision } from './aggregate.js';
import type { CheckOutcome } from './checks/index.js';
import { decodePlaintext, refuseMime, refuseSize, type IntakeError } from './intake.js';
import type { FilesResult } from './files.js';
import { stageOne } from './pipeline.js';
import { buildPrompt, DEFAULT_MAX_DATA_CHARS, randomNonces } from './prompt.js';
import type { JudgmentAcceptance } from './terms.js';
import type { UntrustedData } from './untrusted.js';

export interface PreflightInput {
  plaintext: Uint8Array;
  mime: MimeType;
  acceptance: JudgmentAcceptance;
  format?: MimeType;
  references?: ReadonlyMap<string, Uint8Array>;
  files?: ReadonlyMap<string, FilesResult>;
}

export interface PanelRead {
  chars: number;
  maxChars: number;
  sampling: 'seeded' | 'stride';
}

export interface Preflight {
  plaintextSha256: Sha256;
  bytes: number;
  panelRead?: PanelRead;
  refused?: IntakeError;
  deterministic: CheckOutcome[];
  inconclusive: string[];
  result: PreDecision;
}

export function preflightDelivery(input: PreflightInput): Preflight {
  const { plaintext, mime } = input;
  const head = { plaintextSha256: sha256(plaintext), bytes: plaintext.length };
  const refuse = (refused: IntakeError): Preflight => ({ ...head, refused, deterministic: [], inconclusive: [], result: 'reject' });

  const refused = refuseMime(mime, input.format) ?? refuseSize(plaintext);
  if (refused) return refuse(refused);
  const decoded = decodePlaintext(plaintext, mime);
  if (!decoded.ok) return refuse(decoded.error);

  const { deterministic, inconclusive, next } = stageOne(decoded.value, input.acceptance, input.references, undefined, input.files);
  const read = next === 'panel' || (input.acceptance.rubric?.criteria?.length ?? 0) > 0 ? panelReadOf(decoded.value.data, mime, input.acceptance) : undefined;
  return { ...head, ...(read ? { panelRead: read } : {}), deterministic, inconclusive, result: next };
}

const ANY_SEED = `0x${'00'.repeat(32)}` as const;

function panelReadOf(data: UntrustedData, mime: MimeType, acceptance: JudgmentAcceptance): PanelRead | undefined {
  const chars = data.length;
  if (chars <= DEFAULT_MAX_DATA_CHARS) return undefined;
  let prompt: ReturnType<typeof buildPrompt>;
  try {
    prompt = buildPrompt({ spec: { description: '' }, criteria: acceptance.rubric.criteria, data, nonces: randomNonces(), sample: { seed: ANY_SEED, mime } });
  } catch {
    return undefined;
  }
  if (!prompt.ok || prompt.value.sampling === 'none') return undefined;
  return { chars, maxChars: DEFAULT_MAX_DATA_CHARS, sampling: prompt.value.sampling };
}
