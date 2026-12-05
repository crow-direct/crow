import { checkout, finishDeploy, liveVersion, recordLine, rollback, sh } from '../../../scripts/deploy-lib.mjs';
import { deploySeller } from '../src/deploy-plan.ts';
import { main, probe, readSeller, shell, writeGenerated } from './effects.ts';

process.exit(await finishDeploy(
  await deploySeller({
    args: process.argv.slice(2),
    readSeller,
    writeGenerated,
    main,
    sh: shell,
    checkout: (command) => checkout(command, sh),
    liveVersion: (name) => liveVersion(name, sh),
    rollback: (name, version, message) => rollback(name, version, message, sh),
    recordLine,
    probe,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  }),
  process.argv.slice(2),
));
