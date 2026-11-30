import { main } from '../examples/serve.ts';

const status = await main(process.argv.slice(2));
if (status !== undefined) process.exit(status);
