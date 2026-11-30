import { main } from '../examples/take.ts';

process.exitCode = await main(process.argv.slice(2));
