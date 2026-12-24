import { oneVoice } from '../examples/voice.ts';

oneVoice('setup.mjs');
import { main } from '../examples/setup.ts';

process.exitCode = await main(process.argv.slice(2));
