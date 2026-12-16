import formatsModule from 'ajv-formats/dist/formats.js';
import { instant, realInstant } from './timing.js';
import { schemaValidators, type SchemaValidator } from './validators.generated.js';

export type { SchemaValidator };

export function signedTimestamp(s: string): boolean {
  const ms = realInstant(s);
  return ms !== undefined && ms >= 0;
}

const { fullFormats } = formatsModule;

export const signedValidators = schemaValidators({ uri: fullFormats.uri, 'date-time': { type: 'string', validate: signedTimestamp } });
const LOOSE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const storedTimestamp = (s: string): boolean => LOOSE.test(s) && (instant(s) ?? -1) >= 0;
let stored: ReturnType<typeof schemaValidators> | undefined;
export const storedValidators = (): ReturnType<typeof schemaValidators> => (stored ??= schemaValidators({ uri: fullFormats.uri, 'date-time': { type: 'string', validate: storedTimestamp } }));
export const plainValidators = schemaValidators(fullFormats);
