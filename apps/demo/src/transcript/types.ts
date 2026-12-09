export type CastKey =
  | 'buyer'
  | 'seller'
  | 'benchA'
  | 'benchB'
  | 'benchC'
  | 'backer'
  | 'observer'
  | 'club'
  | 'op1'
  | 'op2'
  | 'chain'
  | 'escrow';

export interface Amount {
  token: string;
  amount: string;
}

export type Via = 'op1' | 'op2' | 'direct';

export interface CheckResult {
  id: string;
  type: string;
  required: boolean;
  passed: boolean;
  detail: string;
}

export interface JudgeSeat {
  seat: number;
  model: string;
  family: string;
  verdict: 'pass' | 'fail' | 'abstain';
  score?: number;
}

export interface BalanceRow {
  who: CastKey;
  amount: Amount;
  reserved?: Amount;
}

interface At {
  atMs: number;
  standIn?: true;
}

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export interface SlateKeys {
  primary: CastKey;
  fallback: CastKey;
  appeal: CastKey;
}

export interface ConsideredAdjudicator {
  name: string;
  who?: CastKey;
  eligible: boolean;
  reasons: string[];
}

export interface AdjudicatorProfile {
  who?: CastKey;
  name: string;
  tagline: string;
  roles: string[];
  selected: 'primary' | 'fallback' | 'appeal' | 'declined';
  declinedBecause?: string[];
  sellerChecks?: string[];
  judges: { id: string; model: string; family: string; effort: string }[];
  harness: string[];
  terms: { label: string; value: string }[];
  history: { rolePlay: true; lines: string[] };
}

export interface VerdictView {
  overall: 'pass' | 'fail' | 'abstain';
  criteria: { id: string; score: number; evidence: string }[];
  injectionSuspected: boolean;
  injectionEvidence?: string;
  rationale: string;
}

export interface PromptView {
  system: string[];
  user: { head: string[]; omitted: number; tail: string[]; lines: number };
}

export interface JudgingTiming {
  afterDeliveryMs: number;
  judgingMs: number;
  panelMs?: number;
  parts?: { what: string; ms: number }[];
}

export type DemoEvent =
  | (At & { kind: 'adjudicator-proposal'; actor: CastKey; registrations: number; rules: string[]; considered: ConsideredAdjudicator[]; proposed: SlateKeys })
  | (At & {
      kind: 'adjudicator-agreement';
      actor: CastKey;
      agreed: SlateKeys;
      policy: string[];
      bondRequired: Amount;
      bonds: { who: CastKey; free: Amount }[];
    })
  | (At & { kind: 'offer'; actor: CastKey; commitmentId: string; price: Amount; fee: Amount; primary: CastKey; fallback: CastKey; appeal: CastKey; disclosure: 'public' | 'judgment' | 'private' })
  | (At & { kind: 'acceptance'; actor: CastKey; bondReserved: Amount; seedCommitment: string })
  | (At & { kind: 'hold'; actor: CastKey; amount: Amount; via: Via })
  | (At & { kind: 'delivery'; actor: CastKey; deliveryHash: string; plaintextSha256: string; ciphertextBytes: number; keyRecipients: CastKey[]; via: Via })
  | (At & { kind: 'checks'; actor: CastKey; results: CheckResult[] })
  | (At & { kind: 'screen'; actor: CastKey; flagged: boolean; signals: string[]; consequence: string })
  | (At & { kind: 'panel'; actor: CastKey; seed: string; seedSource: 'commit-reveal' | 'beacon'; rule: string; judges: JudgeSeat[]; outcome: 'accept' | 'reject' | 'escalate' | 'cure' })
  | (At & {
      kind: 'judge-prompt';
      actor: CastKey;
      seat: number;
      model: string;
      family: string;
      inputHash: string;
      scripted: boolean;
      prompt: PromptView;
      verdict?: VerdictView;
    })
  | (At & { kind: 'decision'; actor: CastKey; role: 'primary' | 'fallback' | 'appeal'; outcome: 'accept' | 'reject'; via: Via; timing?: JudgingTiming })
  | (At & { kind: 'escalation'; actor: CastKey; to: CastKey; reason: string; panelSize: number; families: number })
  | (At & { kind: 'settlement'; actor: CastKey; settlement: 'release' | 'refund' | 'mutual'; payouts: { to: CastKey; amount: Amount; reason: string }[]; keyReleasedTo?: CastKey; via: Via })
  | (At & { kind: 'open'; actor: CastKey; plaintextSha256: string; matchesDelivery: boolean; bytes: number; stripped?: { what: string; count: number } })
  | (At & { kind: 'finality'; actor: CastKey; payee: CastKey; appealWindowSec: number; bondAtRisk: Amount; bondHolder: CastKey })
  | (At & { kind: 'receipt'; actor: CastKey; receiptHash: string })
  | (At & { kind: 'neutrality'; actor: CastKey; target: CastKey; failure: 'refused' | 'offline' | 'revoked'; consequence: string; via?: Via })
  | (At & {
      kind: 'shared-record';
      actor: CastKey;
      parties: { who: CastKey; hash: string; via?: Via }[];
      events: number;
      receipts: number;
      judgmentRecord?: string;
      judgedBy?: CastKey;
      decision?: string;
      match: boolean;
    })
  | (At & { kind: 'balances'; actor: CastKey; label: string; rows: BalanceRow[] })
  | (At & { kind: 'signed'; actor: CastKey; messageType: string; signer: string; body: { [key: string]: Json }; signature: string });

export interface TranscriptSource {
  kind: 'simchain' | 'stand-in' | 'mixed';
  note: string;
}

export interface BeatTranscript {
  format: 'holdback.demo.transcript/v0';
  beat: number;
  title: string;
  summary: string;
  litmus: string;
  mode: 'scripted' | 'live';
  source: TranscriptSource;
  commitmentId?: string;
  events: DemoEvent[];
  adjudicators?: AdjudicatorProfile[];
}

export interface EventSource {
  readonly name: string;
  beats(): readonly number[];
  run(beat: number): Promise<BeatTranscript>;
}
