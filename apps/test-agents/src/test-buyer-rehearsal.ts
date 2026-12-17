import { rmSync, writeFileSync } from 'node:fs';
import { BUDGET, crowBuy, POINTS, rig, type Rig } from './test-buyer-crash.ts';

const DONE = 'Released, exact file, receipt, one funding';

async function clean(r: Rig, n: number): Promise<string> {
  const dir = crowBuy();
  try {
    const id = await r.offer(dir);
    const done = await r.buy(dir, ['approve', 'deal-1', id, BUDGET]);
    const wrong = done.code === 0 ? await r.settled(dir, id) : `exit ${done.code}: ${done.stderr.trim().split('\n').at(-1)}`;
    return `| clean order ${n} | 0 | ${wrong ?? DONE} |`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function fault(r: Rig, point: string, at: string, mode: 'kill' | 'drop' | 'before'): Promise<string> {
  const dir = crowBuy();
  try {
    const id = await r.offer(dir);
    await r.buy(dir, ['approve', 'deal-1', id, BUDGET], { at, mode });
    let restarts = 0;
    let wrong = await r.settled(dir, id).catch((e: Error) => e.message);
    while (wrong && restarts < 3) {
      restarts++;
      const resumed = await r.buy(dir, ['resume', 'deal-1']);
      if (/"funded":false/.test(resumed.stderr)) await r.buy(dir, ['approve', 'deal-1', id, BUDGET]);
      wrong = await r.settled(dir, id).catch((e: Error) => e.message);
    }
    return `| ${mode} at ${point} | ${restarts} | ${wrong ?? DONE} |`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const r = await rig();
const rows: string[] = [];
try {
  for (let n = 1; n <= 10; n++) {
    rows.push(await clean(r, n));
    console.log(rows.at(-1));
  }
  for (const [point, at] of POINTS) {
    for (const mode of ['kill', 'drop', ...(point === 'the agree and funding' ? ['before'] : [])] as const) {
      rows.push(await fault(r, point, at, mode));
      console.log(rows.at(-1));
    }
  }
} finally {
  await r.close();
}
const failed = rows.filter((row) => !row.endsWith(`| ${DONE} |`));
const out = process.argv[2] ?? 'buyer-rehearsal.md';
writeFileSync(out, `# Buyer rehearsal\n\nThe served buy.mjs, on a local test world with Crow's test seller, with nobody watching. Each fault is restarted with resume and, when resume says an approved deal was never funded, its approve line.\n\n| Run | Restarts | Result |\n| --- | --- | --- |\n${rows.join('\n')}\n\n${failed.length} of ${rows.length} runs failed.\n`);
console.log(`buyer rehearsal: ${rows.length - failed.length} of ${rows.length} runs ended ${DONE}; report in ${out}`);
process.exit(failed.length ? 1 : 0);
