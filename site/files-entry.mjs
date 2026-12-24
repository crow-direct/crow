import { oneVoice } from '../examples/voice.ts';

oneVoice('files.mjs');
import { main } from '../examples/files.ts';

process.exitCode = await main(process.argv.slice(2));
