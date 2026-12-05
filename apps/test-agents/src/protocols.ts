import DATASET from './agent-payment-protocols.json' with { type: 'json' };
import { QUOTE_TIMING } from './catalog.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export const PROTOCOLS_ID = 'agent-payment-protocols';
export const PROTOCOLS_PATH = '/protocols';
export const PROTOCOLS_PRICE_UNITS = '1000000';
export const PROTOCOLS_MIN = 12;
export const PROTOCOLS_MAX = 40;

const FIELDS = ['steward', 'what_it_is', 'buyer_needs', 'seller_needs', 'money_between_payment_and_delivery', 'work_checked_before_final', 'refunds_and_disputes', 'spending_limits', 'assets_and_rails', 'identity_checks', 'availability'] as const;
const cell = { anyOf: [{ type: 'string', minLength: 1 }, { type: 'null' }] };
const day = { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' };

export const PROTOCOLS_DELIVERABLE = {
  kind: 'document',
  description:
    "Crow's dataset of agent payment protocols, December 2026 edition: one JSON file that compares protocols through which AI agents pay or are paid, Crow among them, on 11 fields. Each cell was read from the protocol's own pages and names its source address; a cell the pages do not answer is null, with the reason in gaps. Written by Crow from public pages. The checks prove the file's shape, not that a cell is true.",
  format: 'application/json',
};

export const PROTOCOLS_CHECKS = [
  {
    id: 'shape',
    type: 'json_schema',
    required: true,
    schema: {
      type: 'object',
      required: ['about', 'protocols', 'comparison', 'gaps'],
      properties: {
        about: { type: 'object', required: ['author', 'date', 'disclosure', 'method'], properties: { author: { const: 'Crow' }, date: day, disclosure: { type: 'string', minLength: 20 }, method: { type: 'string', minLength: 100 } } },
        protocols: {
          type: 'array',
          minItems: PROTOCOLS_MIN,
          maxItems: PROTOCOLS_MAX,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'name', ...FIELDS, 'quote', 'sources', 'read_on'],
            properties: {
              id: { type: 'string', pattern: '^[a-z0-9-]+$' },
              name: { type: 'string', minLength: 1 },
              ...Object.fromEntries(FIELDS.map((f) => [f, cell])),
              quote: { anyOf: [{ type: 'object', required: ['text', 'source'], properties: { text: { type: 'string', minLength: 1, maxLength: 120 }, source: { type: 'string', pattern: '^https://' } } }, { type: 'null' }] },
              sources: { type: 'object' },
              read_on: day,
            },
          },
        },
        comparison: { type: 'array', minItems: 4, items: { type: 'object', required: ['title', 'text'], properties: { title: { type: 'string', minLength: 1 }, text: { type: 'string', minLength: 50 } } } },
        gaps: { type: 'array', items: { type: 'object', required: ['protocol', 'field', 'reason'], properties: { protocol: { type: 'string' }, field: { type: 'string' }, reason: { type: 'string', minLength: 1 } } } },
      },
    },
  },
  { id: 'hidden', type: 'hidden_characters_max', required: true, max: { total: 0 } },
];

export const PROTOCOLS_DESCRIPTION = `Crow's dataset of agent payment protocols, December 2026: one JSON file comparing ${(DATASET as J).protocols.length} protocols on 11 fields, each cell with its source address, read from the protocols' own pages. 1 tUSDC; scope {}; two checks decide, no judge.`;

export const protocolsWork = (): string => `${JSON.stringify(DATASET, null, 1)}\n`;

export const protocolsTerms = (): { deliverable: J; checks: J[] } => ({ deliverable: PROTOCOLS_DELIVERABLE, checks: PROTOCOLS_CHECKS });

export function protocolsDefaults(): J {
  return { version: 1, deliverable: PROTOCOLS_DELIVERABLE, checks: PROTOCOLS_CHECKS, timing: QUOTE_TIMING, scope: {}, options: {} };
}
