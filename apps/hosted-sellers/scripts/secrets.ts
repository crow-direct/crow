import { setSecrets } from '../src/deploy-plan.ts';
import { fileExists, newCredential, newSigningKey, privateDir, probe, readSeller, shell, stdin, writeSecretFile } from './effects.ts';

process.exit(
  await setSecrets({
    args: process.argv.slice(2),
    readSeller,
    probe,
    fileExists,
    stdin,
    privateDir,
    writeSecretFile,
    newSigningKey,
    newCredential,
    sh: shell,
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  }),
);
