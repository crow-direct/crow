import { main } from '../tools/verdict/cli.ts';

process.exitCode = await main(process.argv.slice(2));
