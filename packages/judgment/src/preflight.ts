import type { MimeType, Sha256 } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import type { PreDecision } from './aggregate.js';
import type { CheckOutcome } from './checks/index.js';
import { decodePlaintext, refuseMime, refuseSize, type IntakeError } from './intake.js';
import { stageOne } from './pipeline.js';
import type { JudgmentAcceptance } from './terms.js';

export interface PreflightInput {
  plaintext: Uint8Array;
  mime: MimeType;
  acceptance: JudgmentAcceptance;
  format?: MimeType;
  references?: ReadonlyMap<string, Uint8Array>;
}

export interface Preflight {
  plaintextSha256: Sha256;
  bytes: number;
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

  const { deterministic, inconclusive, next } = stageOne(decoded.value, input.acceptance, input.references);
  return { ...head, deterministic, inconclusive, result: next };
}
