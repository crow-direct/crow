import { spawn, spawnSync } from 'node:child_process';
import { DEAL_LANES, laneKey } from '@holdback/settlement/live';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const WORKER = 'holdback-op1';
const NAME = 'SEPOLIA_RELAYER_KEY';

const list = spawnSync('pnpm', ['exec', 'wrangler', 'secret', 'list', '--name', WORKER, '--format', 'json'], { cwd: new URL('../../../', import.meta.url), encoding: 'utf8' });
if (list.status !== 0) {
  console.error(`wrangler secret list failed (exit ${list.status}); log in with wrangler first`);
  process.exit(1);
}
const names = JSON.parse(list.stdout.slice(list.stdout.indexOf('['))).map((s) => s.name);
if (names.includes(NAME) && !process.argv.includes('--replace')) {
  console.error(`refusing: ${WORKER} already has ${NAME}; a replacement strands the Sepolia ETH on the old lanes. Pass --replace to make a new one anyway.`);
  process.exit(2);
}

const key = generatePrivateKey();
const lanes = [key, ...Array.from({ length: DEAL_LANES }, (_, i) => laneKey(key, i + 1))].map((k) => privateKeyToAccount(k).address);
const child = spawn('pnpm', ['exec', 'wrangler', 'secret', 'bulk', '--name', WORKER], { cwd: new URL('../../../', import.meta.url), stdio: ['pipe', 'inherit', 'inherit'] });
child.stdin.end(JSON.stringify({ [NAME]: key }));
child.on('exit', (code) => {
  if (code !== 0) {
    console.error(`wrangler secret bulk exited with ${code}; nothing was set, and the key is gone with this process`);
    process.exit(code ?? 1);
  }
  console.log(`Set ${NAME} on ${WORKER}. Public addresses (Sepolia only):`);
  console.log(`  funding lane (fund this one): ${lanes[0]}`);
  for (const [i, a] of lanes.slice(1).entries()) console.log(`  deal lane ${i + 1}: ${a}`);
});
