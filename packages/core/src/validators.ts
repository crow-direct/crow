import formatsModule from 'ajv-formats/dist/formats.js';
import { realInstant } from './timing.js';
import { schemaValidators, type SchemaValidator } from './validators.generated.js';

export type { SchemaValidator };

export function signedTimestamp(s: string): boolean {
  const ms = realInstant(s);
  return ms !== undefined && ms >= 0;
}

const { fullFormats } = formatsModule;

export const signedValidators = schemaValidators({ uri: fullFormats.uri, 'date-time': { type: 'string', validate: signedTimestamp } });
export const plainValidators = schemaValidators(fullFormats);
