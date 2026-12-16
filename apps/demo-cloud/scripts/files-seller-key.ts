import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const folder = join(homedir(), 'crow-files-seller');
const file = join(folder, 'key.env');
const key = generatePrivateKey();
mkdirSync(folder, { recursive: true, mode: 0o700 });
try {
  writeFileSync(file, `HOLDBACK_FILES_SELLER_KEY=${key}\n`, { flag: 'wx', mode: 0o600 });
} catch {
  console.error(`Nothing was made: ${file} is already there, or cannot be written. Move it away first if you want a new seller.`);
  process.exit(1);
}
console.log(`The key is in ${file}. Only you can read it. Do not send it to anyone.`);
console.log(`Send this address, which is public: ${privateKeyToAccount(key).address.toLowerCase()}`);
