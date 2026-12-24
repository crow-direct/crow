import { oneVoice } from '../examples/voice.ts';

oneVoice('take.mjs');
import { main } from '../examples/take.ts';

process.exitCode = await main(process.argv.slice(2));
