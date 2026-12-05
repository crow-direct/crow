import formatsModule from 'ajv-formats/dist/formats.js';
import { schemaValidators, type SchemaValidator } from './validators.generated.js';

export type { SchemaValidator };

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
export function signedTimestamp(s: string): boolean {
  const ms = Date.parse(s);
  return RFC3339.test(s) && Number.isFinite(ms) && ms >= 0 && ms % 1000 === 0;
}

const { fullFormats } = formatsModule;

export const signedValidators = schemaValidators({ uri: fullFormats.uri, 'date-time': { type: 'string', validate: signedTimestamp } });
export const plainValidators = schemaValidators(fullFormats);
