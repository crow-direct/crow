import { spawn, spawnSync } from 'node:child_process';
import { generatePrivateKey } from 'viem/accounts';
import { publicOf, SEED_VAR } from '../src/keys.ts';

const WORKER = 'crow-test-agents';
const NAME = SEED_VAR;

const list = spawnSync('npx', ['-y', 'wrangler@4.151.3', 'secret', 'list', '--name', WORKER, '--format', 'json'], { encoding: 'utf8' });
if (list.status !== 0) {
  console.error(`wrangler secret list failed (exit ${list.status}); log in with wrangler first, and deploy ${WORKER} once`);
  process.exit(1);
}
const names = JSON.parse(list.stdout.slice(list.stdout.indexOf('['))).map((s) => s.name);
if (names.includes(NAME) && !process.argv.includes('--replace')) {
  console.error(`refusing: ${WORKER} already has ${NAME}; a replacement changes the intake key and the keys of open deals. Pass --replace to make a new one anyway.`);
  process.exit(2);
}

const seed = generatePrivateKey();
const publicKey = publicOf(seed, 'seller/intake').encryptionPublicKey;
const child = spawn('npx', ['-y', 'wrangler@4.151.3', 'secret', 'bulk', '--name', WORKER], { stdio: ['pipe', 'inherit', 'inherit'] });
child.stdin.end(JSON.stringify({ [NAME]: seed }));
child.on('exit', (code) => {
  if (code !== 0) {
    console.error(`wrangler secret bulk exited with ${code}; nothing was set, and the secret is gone with this process`);
    process.exit(code ?? 1);
  }
  console.log(`Set ${NAME} on ${WORKER}. The test seller's intake encryption key (public): ${publicKey}`);
});
