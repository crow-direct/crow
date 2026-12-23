import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { utf8 } from './_helpers.js';
import { JUDGED_MAX_PLAINTEXT_BYTES } from './intake.js';
import { hasRepeatedKey, repeatedKeys } from './json-keys.js';
import { anchorIndex, resolves, workView } from './refs.js';
import { UntrustedData } from './untrusted.js';

const nested = (depth: number): string => `${'['.repeat(depth)}0${']'.repeat(depth)}`;
const locatorChars = (index: Map<string, string>): number => [...index.values()].reduce((n, at) => n + at.length, 0);

describe('audit-b refs: the anchor index of a delivered JSON work', () => {
  it('holds: a flat work of 2,000 entries is indexed with locators that add up to a few times its size', () => {
    const text = JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ id: i })));
    const index = anchorIndex(utf8(text), 'application/json');
    expect(index.size).toBe(4001);
    expect(locatorChars(index)).toBeLessThanOrEqual(4 * text.length);
  });

  it.fails('open VJ-18: a work nested 3,000 deep (6 KB) is indexed with locators that add up to a few times its size', () => {
    const text = nested(3000);
    expect(text.length).toBeLessThan(JUDGED_MAX_PLAINTEXT_BYTES / 100);
    const index = anchorIndex(utf8(text), 'application/json');
    expect(index.size).toBeGreaterThan(0);
    expect(locatorChars(index)).toBeLessThanOrEqual(64 * text.length);
  });

  it('holds: the judges\' own view of the same deep work is built without walking it', () => {
    const text = nested(200_000);
    const started = performance.now();
    const view = workView({ data: UntrustedData.wrap(text), mime: 'application/json' });
    expect(view.kind).toBe('json');
    expect(resolves(view, `${'/0'.repeat(255)}`)).toBe(true);
    expect(resolves(view, `${'/0'.repeat(256)}/1`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe('audit-b json keys: the repeated-key reader', () => {
  const key = fc.constantFrom('a', 'b', '', '__proto__', 'constructor', 'k"q', 'k\\s', 'k,{}[]:', 'é', '\u{1F600}', 'a\nb');
  const scalar = fc.constantFrom<unknown>(null, true, 0, -1.5, 'x', '{', '}', '"a":1,"a":2', '[', ',', ':', '\\', '\\"');
  type Node = { kind: 'scalar'; value: unknown } | { kind: 'array'; items: Node[] } | { kind: 'object'; entries: Array<[string, Node]> };
  const node: fc.Arbitrary<Node> = fc.letrec<{ n: Node }>((tie) => ({
    n: fc.oneof(
      { depthSize: 'small' },
      scalar.map((value): Node => ({ kind: 'scalar', value })),
      fc.array(tie('n'), { maxLength: 3 }).map((items): Node => ({ kind: 'array', items })),
      fc.uniqueArray(fc.tuple(key, tie('n')), { maxLength: 3, selector: ([k]) => k }).map((entries): Node => ({ kind: 'object', entries })),
    ),
  })).n;
  const spell = (k: string, escaped: boolean): string => (escaped && k.length > 0 ? `"\\u${k.charCodeAt(0).toString(16).padStart(4, '0')}${JSON.stringify(k.slice(1)).slice(1)}` : JSON.stringify(k));
  const write = (n: Node, gap: string): string =>
    n.kind === 'scalar' ? JSON.stringify(n.value) : n.kind === 'array' ? `[${gap}${n.items.map((x) => write(x, gap)).join(`,${gap}`)}${gap}]` : `{${gap}${n.entries.map(([k, v]) => `${JSON.stringify(k)}${gap}:${gap}${write(v, gap)}`).join(`,${gap}`)}${gap}}`;
  const objects = (n: Node): Array<Extract<Node, { kind: 'object' }>> => (n.kind === 'scalar' ? [] : n.kind === 'array' ? n.items.flatMap(objects) : [n, ...n.entries.flatMap(([, v]) => objects(v))]);

  it('holds: a document with no repeated key has none found, whatever its strings hold (property)', () => {
    fc.assert(
      fc.property(node, fc.constantFrom('', ' ', '\n\t'), (n, gap) => {
        const text = write(n, gap);
        JSON.parse(text);
        expect(hasRepeatedKey(text)).toBe(false);
      }),
      { seed: 12, numRuns: 3000 },
    );
  });

  it('holds: one key written twice in any object is found, also when one spelling uses an escape (property)', () => {
    fc.assert(
      fc.property(node, fc.nat(), fc.nat(), fc.boolean(), fc.constantFrom('', ' '), (n, pickObject, pickEntry, escaped, gap) => {
        const withKeys = objects(n).filter((o) => o.entries.length > 0);
        fc.pre(withKeys.length > 0);
        const target = withKeys[pickObject % withKeys.length]!;
        const [k] = target.entries[pickEntry % target.entries.length]!;
        const marker = '"@@dup@@":0';
        target.entries.push(['@@dup@@', { kind: 'scalar', value: 0 }]);
        const text = write(n, gap).replace(`"@@dup@@"${gap}:${gap}0`, `${spell(k, escaped)}:1`);
        target.entries.pop();
        expect(text.includes(marker)).toBe(false);
        JSON.parse(text);
        expect(hasRepeatedKey(text)).toBe(true);
        const found: string[] = [];
        repeatedKeys(text, (_path, name) => void found.push(name));
        expect(found).toEqual([k]);
      }),
      { seed: 13, numRuns: 3000 },
    );
  });
});
