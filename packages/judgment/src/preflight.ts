import type { MimeType, Sha256 } from '@holdback/core';
import { sha256 } from '@holdback/core/crypto';
import type { PreDecision } from './aggregate.js';
import type { CheckOutcome } from './checks/index.js';
import { decodePlaintext, judgedBytes, refuseMime, refuseSize, type IntakeError } from './intake.js';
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
  view?: { sha256: Sha256; bytes: number };
  refused?: IntakeError;
  deterministic: CheckOutcome[];
  inconclusive: string[];
  result: PreDecision;
}

export function preflightDelivery(input: PreflightInput): Preflight {
  const { plaintext, mime } = input;
  const head = { plaintextSha256: sha256(plaintext), bytes: plaintext.length };
  const refuse = (refused: IntakeError): Preflight => ({ ...head, refused, deterministic: [], inconclusive: [], result: 'reject' });

  const view = input.acceptance.judgedView;
  const refused = refuseMime(mime, input.format) ?? refuseSize(plaintext, view);
  if (refused) return refuse(refused);
  const judged = judgedBytes(plaintext, mime, view);
  if (!judged.ok) return refuse(judged.error);
  const viewed = judged.value.view ? { view: judged.value.view } : {};
  const decoded = decodePlaintext(judged.value.bytes, mime);
  if (!decoded.ok) return { ...refuse(decoded.error), ...viewed };

  const { deterministic, inconclusive, next } = stageOne(decoded.value, input.acceptance, input.references);
  return { ...head, ...viewed, deterministic, inconclusive, result: next };
}
