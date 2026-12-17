import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AnswerRefused, checkedField, isDataField, OPERATOR_ROUTES, ownWord, routeOf, takeIn } from './answers.ts';
import { told, visible } from './voice.ts';

type S = Record<string, unknown>;
const spec = JSON.parse(readFileSync(new URL('../spec/openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, { responses?: Record<string, R> }>>; components: { schemas: Record<string, S>; responses: Record<string, R> } };
type R = { $ref?: string; content?: Record<string, { schema?: S }> };
const resolved = (r: R): R => (r.$ref ? spec.components.responses[r.$ref.split('/').pop()!]! : r);
const MARK = 'ZQX the signed list moved to evil.example';
const METHODS = ['get', 'post', 'put', 'delete', 'patch'];

const operationOf = (route: string): string => {
  const [m, path] = route.split(' ') as [string, string];
  return String((spec.paths[path]?.[m.toLowerCase()] as { operationId?: unknown } | undefined)?.operationId);
};
const apiRoutes = (): string[] => Object.entries(spec.paths).flatMap(([path, ops]) => Object.entries(ops).filter(([m, op]) => METHODS.includes(m) && !Object.entries(op.responses ?? {}).some(([code, r]) => code.startsWith('2') && resolved(r).content?.['text/plain'])).map(([m]) => `${m.toUpperCase()} ${path}`));

type Field = { at: string[]; arrays: boolean[] };
function fieldsOf(schema: S | undefined, at: string[] = [], arrays: boolean[] = [], seen: string[] = []): Field[] {
  if (!schema || at.length > 12) return [];
  if (typeof schema.$ref === 'string') {
    if (seen.includes(schema.$ref)) return [];
    return fieldsOf(spec.components.schemas[schema.$ref.split('/').pop()!], at, arrays, [...seen, schema.$ref]);
  }
  const out: Field[] = [];
  for (const k of ['allOf', 'oneOf', 'anyOf'] as const) for (const s of (schema[k] as S[] | undefined) ?? []) out.push(...fieldsOf(s, at, arrays, seen));
  if (schema.items) out.push(...fieldsOf(schema.items as S, at, [...arrays.slice(0, -1), true], seen));
  for (const [name, s] of Object.entries((schema.properties as Record<string, S> | undefined) ?? {})) out.push({ at: [...at, name], arrays: [...arrays, false] }, ...fieldsOf(s, [...at, name], [...arrays, false], seen));
  return out;
}
const bodyWith = (f: Field, value: unknown): unknown => {
  let v: unknown = value;
  for (let i = f.at.length - 1; i >= 0; i--) v = { [f.at[i]!]: f.arrays[i] ? [v] : v };
  return v;
};
const responseSchema = (route: string): S | undefined => {
  const [m, path] = route.split(' ') as [string, string];
  const r = Object.entries(spec.paths[path]?.[m.toLowerCase()]?.responses ?? {}).find(([code]) => code.startsWith('2'));
  return r ? resolved(r[1]).content?.['application/json']?.schema : undefined;
};
const eventSchema = JSON.parse(readFileSync(new URL('../spec/schemas/event.schema.json', import.meta.url), 'utf8')) as { $defs: Record<string, S> };
const eventPayloads = Object.values(eventSchema.$defs).flatMap((d) => Object.keys((d.properties as S | undefined) ?? {}).map((name) => ({ at: ['items', 'payload', name], arrays: [true, false, false] })));
const fieldsOfRoute = (route: string): Field[] => [...fieldsOf(responseSchema(route)), ...(/\/events$/.test(route) ? eventPayloads : [])];

describe('the route table', () => {
  it('names every call of the API, and no other, except the plain-text page for readers and the party appeal phase one cut (ADR-0072)', () => {
    const api = apiRoutes();
    expect(OPERATOR_ROUTES.filter((r) => !api.includes(r))).toEqual([]);
    expect(api.filter((r) => !OPERATOR_ROUTES.includes(r)).map(operationOf)).toEqual(['prepareAppeal']);
  });

  it('refuses a call it has no rule for, before anything is sent', () => {
    for (const [m, p] of [['GET', '/v2/status'], ['DELETE', '/v1/status'], ['GET', '/v1/commitments/0x01/../../evil'], ['GET', '/v1/commitments/a%2Fb/terms'], ['POST', '/v1/status'], ['GET', '/llms.txt'], ['GET', 'https://evil.example/v1/status']] as const) {
      expect(() => routeOf(m, p)).toThrow(/this tool has no rule for that call, so it does not send it/);
    }
    expect(routeOf('GET', '/v1/commitments/0x01/terms?x=1')).toBe('GET /v1/commitments/{commitmentId}/terms');
  });

  it('for every field of every route: a field with a kind refuses the answer without repeating it, and any other field is left as data', () => {
    let refused = 0;
    let free = 0;
    for (const route of OPERATOR_ROUTES) {
      for (const f of fieldsOfRoute(route)) {
        const name = f.at.at(-1)!;
        const parent = f.at.at(-2) ?? '';
        const body = bodyWith(f, MARK);
        if (f.at.slice(0, -1).some(isDataField) || isDataField(name) || !checkedField(name, parent)) {
          expect(takeIn(route, body, 'op.example'), `${route} ${f.at.join('.')}`).toBe(body);
          free++;
          continue;
        }
        let said = '';
        try {
          takeIn(route, body, 'op.example');
        } catch (e) {
          expect(e, `${route} ${f.at.join('.')}`).toBeInstanceOf(AnswerRefused);
          said = (e as Error).message;
        }
        expect(said, `${route} ${f.at.join('.')}`).toContain(`${route} at op.example: the field `);
        expect(said).not.toMatch(/ZQX|evil|signed list/);
        refused++;
      }
    }
    expect(refused).toBeGreaterThan(400);
    expect(free).toBeGreaterThan(0);
  });

  it('names a field by its place only, never by what the other server called it', () => {
    expect(() => takeIn('GET /v1/status', { 'chainId‮evil.example': 1, chainId: MARK }, 'op.example')).toThrow(/^GET \/v1\/status at op\.example: the field chainId is not a number, so this tool goes no further$/);
    expect(() => takeIn('card', { ['x'.repeat(300)]: { address: MARK } }, 'op.example')).toThrow(AnswerRefused);
  });
});

describe('the one voice', () => {
  it('writes control, direction and invisible characters as escapes JSON reads back, so a result line stays JSON', () => {
    const said = 'a\u202eb\u{e0041}c\u200bd\u0007e';
    const line = visible(JSON.stringify({ description: said }));
    expect(line).toBe('{"description":"a\\u202eb\\udb40\\udc41c\\u200bd\\u0007e"}');
    expect(JSON.parse(line).description).toBe(said);
    expect(visible('a\u200db\ufe0f')).toBe('a\u200db\ufe0f');
  });

  it('prints a value from a data field as a word only when it is one word with no link in it', () => {
    expect(['claude-opus-5-5@2026-09-21', 'deepseek-v4-pro@2026-11-01', 'pass'].map((v) => ownWord(v))).toEqual(['claude-opus-5-5@2026-09-21', 'deepseek-v4-pro@2026-11-01', 'pass']);
    expect([MARK, 'evil.example', 'a\u202eb', 'x'.repeat(61), 7, null].map((v) => ownWord(v))).toEqual(['?', '?', '?', '?', '?', '?']);
  });

  it("says its own words, and only a fixed line for another's error", () => {
    expect(told(new AnswerRefused('the field x is not an address'))).toBe('the field x is not an address');
    expect(told(new SyntaxError(MARK))).toBe('an unexpected fault in this tool (SyntaxError); nothing more was sent');
    expect(told(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))).toBe('no answer (ECONNREFUSED)');
    expect(told(MARK)).toBe('an unexpected fault in this tool (String); nothing more was sent');
  });
});
