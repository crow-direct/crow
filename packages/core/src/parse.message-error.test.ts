import { readdirSync, readFileSync } from 'node:fs';
import { sha256 } from 'viem';
import { describe, expect, it } from 'vitest';
import { parseMessage } from './parse.js';
import { signedValidators } from './validators.js';

const dir = new URL('../../../spec/examples/', import.meta.url);
const examples = readdirSync(dir)
  .filter((f) => f.startsWith('messages.') && f.endsWith('.example.json'))
  .map((f) => [f, JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as Record<string, unknown>] as const);
const decision = examples.find(([f]) => f === 'messages.decision.example.json')![1];
const detail = (m: unknown) => {
  const r = parseMessage(m);
  expect(r.ok).toBe(false);
  return r.ok ? '' : r.error.detail;
};
const signature = `0x${'ab'.repeat(48)}` as const;
const required = (type: string): string[] => {
  const schema = JSON.parse(readFileSync(new URL('../../../spec/schemas/messages.schema.json', import.meta.url), 'utf8')) as { $defs: Record<string, { required?: string[] }> };
  return schema.$defs[type]?.required ?? [];
};
const without = (m: Record<string, unknown>, k: string) => Object.fromEntries(Object.entries(m).filter(([f]) => f !== k));
const fallback = (beacon: Record<string, unknown>) => ({ ...decision, role: 'fallback', beacon });

describe('a refused message is told why by its own type (T-574)', () => {
  it('a drand beacon without its signature is told it needs the signature, not a seller', () => {
    const d = detail(fallback({ source: 'drand-quicknet', round: 5, value: sha256(signature) }));
    expect(d).toBe("messages: /beacon must have required property 'signature'");
  });

  it('the same beacon with its signature passes the schema (the rule is unchanged)', () => {
    const r = parseMessage(fallback({ source: 'drand-quicknet', round: 5, value: sha256(signature), signature }));
    expect(r.ok ? 'ok' : r.error.detail).not.toMatch(/required property|additional properties|must match/);
  });

  it('a sim beacon with a signature is told so at the beacon', () => {
    expect(detail(fallback({ source: 'sim', round: 5, value: sha256(signature), signature }))).toMatch(/^messages: \/beacon /);
  });

  it('every example message, without each field its type requires, is refused and told that field', () => {
    for (const [file, m] of examples) {
      const type = m['type'] as string;
      expect(Object.hasOwn(signedValidators, `messages#${type}`), file).toBe(true);
      for (const field of required(type).filter((f) => f !== 'type')) {
        expect(detail(without(m, field)), `${file} without ${field}`).toBe(`messages: / must have required property '${field}'`);
      }
    }
  });

  it('every example message with a field its type does not allow is refused and told so', () => {
    for (const [file, m] of examples) expect(detail({ ...m, extra: 1 }), file).toBe('messages: / must NOT have additional properties');
  });

  it('every example message with one field of the wrong kind is told that field', () => {
    for (const [file, m] of examples) {
      for (const field of Object.keys(m).filter((f) => f !== 'type')) {
        const wrong = typeof m[field] === 'number' ? 'x' : 12345;
        expect(detail({ ...m, [field]: wrong }), `${file} with ${field} ${String(wrong)}`).toMatch(new RegExp(`^messages: /${field}(/| )`));
      }
    }
  });

  it('every example message still parses', () => {
    for (const [file, m] of examples) {
      const r = parseMessage(m);
      expect(r.ok ? 'ok' : r.error.detail, file).toBe('ok');
    }
  });

  it('a type that names no message is told so, and a message with no type keeps the schema text', () => {
    expect(detail({ ...decision, type: 'Decisions' })).toBe('messages: /type is not a message type');
    expect(detail(without(decision, 'type'))).toMatch(/^messages: \//);
  });
});
