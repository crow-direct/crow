export type JsonPath = ReadonlyArray<string | number>;

export function repeatedKeys(text: string, onRepeat: (path: JsonPath, key: string) => boolean | void): void {
  type Frame = { kind: 'obj'; keys: Set<string> | undefined; awaitKey: boolean; key: string | undefined } | { kind: 'arr'; index: number };
  const stack: Frame[] = [];
  const pathOf = (): Array<string | number> => stack.slice(0, -1).map((f) => (f.kind === 'obj' ? (f.key ?? '') : f.index));
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      let j = i + 1;
      while (j < text.length && text.charCodeAt(j) !== 0x22) j += text.charCodeAt(j) === 0x5c ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.kind === 'obj' && top.awaitKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if ((top.keys ? top.keys.has(key) : top.key === key) && onRepeat(pathOf(), key) === true) return;
        if (top.key !== undefined) (top.keys ??= new Set([top.key])).add(key);
        top.key = key;
        top.awaitKey = false;
      }
      i = j;
    } else if (c === 0x7b) stack.push({ kind: 'obj', keys: undefined, awaitKey: true, key: undefined });
    else if (c === 0x5b) stack.push({ kind: 'arr', index: 0 });
    else if (c === 0x7d || c === 0x5d) stack.pop();
    else if (c === 0x2c) {
      const top = stack[stack.length - 1];
      if (top?.kind === 'obj') top.awaitKey = true;
      else if (top) top.index++;
    }
  }
}

export function hasRepeatedKey(text: string): boolean {
  let found = false;
  repeatedKeys(text, () => (found = true));
  return found;
}
