import { oneVoice } from '../examples/voice.ts';

oneVoice('verdict.mjs');
import { main } from '../tools/verdict/cli.ts';

process.exitCode = await main(process.argv.slice(2));
