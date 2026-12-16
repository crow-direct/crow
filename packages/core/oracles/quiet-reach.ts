import { afterAll, afterEach, beforeAll } from 'vitest';

const REACH = /^(\S+) (.+) reach (\{.*\})\n$/;

export function summaryOf(lines: readonly string[]): string {
  const laws = new Map<string, { units: number; counts: Map<string, number> }>();
  for (const line of lines) {
    const [, id, , json] = REACH.exec(line)!;
    const law = laws.get(id!) ?? { units: 0, counts: new Map<string, number>() };
    law.units += 1;
    for (const [state, n] of Object.entries(JSON.parse(json!) as Record<string, number>)) law.counts.set(state, (law.counts.get(state) ?? 0) + n);
    laws.set(id!, law);
  }
  return [...laws]
    .map(([id, { units, counts }]) => {
      const missed = [...counts].filter(([, n]) => n === 0).map(([state]) => state);
      return `${id}: ${units} groups of histories passed, ${counts.size - missed.length} of ${counts.size} states reached${missed.length ? `, not reached: ${missed.join(', ')}` : ''}\n`;
    })
    .join('');
}

export function quietReach(): void {
  const held: string[] = [];
  const write = process.stdout.write;
  let failed = false;
  beforeAll(() => {
    process.stdout.write = function (this: NodeJS.WriteStream, ...args: Parameters<typeof write>) {
      if (typeof args[0] !== 'string' || !REACH.test(args[0])) return write.apply(process.stdout, args);
      held.push(args[0]);
      return true;
    } as typeof write;
  });
  afterEach(({ task }) => {
    failed ||= task.result?.state === 'fail';
  });
  afterAll(() => {
    process.stdout.write = write;
    process.stdout.write(failed ? held.join('') : summaryOf(held));
  });
}
