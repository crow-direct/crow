import { spawn, spawnSync } from 'node:child_process';
import { DEAL_LANES, laneKey } from '@holdback/settlement/live';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const flag = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};
const NETWORKS = { sepolia: { name: 'SEPOLIA_RELAYER_KEY', title: 'Ethereum Sepolia' }, 'base-sepolia': { name: 'BASE_SEPOLIA_RELAYER_KEY', title: 'Base Sepolia' } };
const network = NETWORKS[flag('network', 'sepolia')];
const WORKER = flag('worker', 'holdback-op1');
if (!network || !/^[a-z0-9-]+$/.test(WORKER ?? '')) {
  console.error(`usage: node apps/demo-cloud/scripts/relayer.mjs [--network ${Object.keys(NETWORKS).join('|')}] [--worker <name>] [--replace]`);
  process.exit(2);
}
const NAME = network.name;

const list = spawnSync('pnpm', ['exec', 'wrangler', 'secret', 'list', '--name', WORKER, '--format', 'json'], { cwd: new URL('../../../', import.meta.url), encoding: 'utf8' });
if (list.status !== 0) {
  console.error(`wrangler secret list failed (exit ${list.status}); log in with wrangler first`);
  process.exit(1);
}
const names = JSON.parse(list.stdout.slice(list.stdout.indexOf('['))).map((s) => s.name);
if (names.includes(NAME) && !process.argv.includes('--replace')) {
  console.error(`refusing: ${WORKER} already has ${NAME}; a replacement strands the test ETH on the old lanes. Pass --replace to make a new one anyway.`);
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
  console.log(`Set ${NAME} on ${WORKER}. Public addresses (${network.title} only):`);
  console.log(`  funding lane (fund this one): ${lanes[0]}`);
  for (const [i, a] of lanes.slice(1).entries()) console.log(`  deal lane ${i + 1}: ${a}`);
});
