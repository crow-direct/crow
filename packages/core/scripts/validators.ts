import { writeFileSync } from 'node:fs';
import { schemaFiles, validatorsSource } from '../src/validators-codegen.ts';

const out = new URL('../src/validators.generated.ts', import.meta.url);
const source = validatorsSource();
writeFileSync(out, source);
console.log(`wrote packages/core/src/validators.generated.ts: ${schemaFiles().length} schemas, ${Math.round(source.length / 1024)} KiB`);
