type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export type RefusalStage = 'wrong_workspace' | 'wrong_scope' | 'files_not_added' | 'not_converted' | 'not_salted' | 'intake' | 'checks';

export interface CheckReason {
  checkId: string;
  required: boolean;
  outcome: 'fail' | 'open';
  pointer?: string;
  message: string;
}

export interface RefusalReason {
  stage: RefusalStage;
  code?: string;
  field?: string;
  message: string;
  checks: CheckReason[];
}

export interface RefusalDetail {
  result: string;
  checks: Array<{ checkId: string; required: boolean; outcome: 'fail' | 'open'; detail?: string }>;
  refused?: { code: string; detail?: string };
  conversion?: string;
  conversionField?: string;
  conversionSafe?: string;
  scopeField?: string;
  salt?: string;
  [k: string]: unknown;
}

const STAGE_MESSAGE: Record<Exclude<RefusalStage, 'checks' | 'not_converted' | 'intake' | 'not_salted'>, string> = {
  wrong_workspace: 'the job did not run in the pinned workspace',
  wrong_scope: "the job's request is not the deal's scope",
  files_not_added: "the result's files or its artifacts could not be added",
};
const SALT_MESSAGES = ['the report is not UTF-8 text', 'the report is not JSON', 'the report is not a JSON object', 'the report already has a top-level salt'];
const INTAKE_CODES = /^[a-z][a-z0-9_]{0,40}$/;
const NAME = /^[A-Za-z0-9_.-]{1,80}$/;
const GENERIC_CHECK = 'the check fails on this report';
const GENERIC_SCHEMA = 'the value does not match the schema';

const isRecord = (v: J): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);
const seg = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');

export function schemaNames(schema: J, out = new Set<string>(), depth = 0): Set<string> {
  if (depth > 64 || schema === null || typeof schema !== 'object') return out;
  if (Array.isArray(schema)) {
    for (const s of schema) schemaNames(s, out, depth + 1);
    return out;
  }
  if (isRecord(schema.properties)) for (const k of Object.keys(schema.properties)) out.add(k);
  if (Array.isArray(schema.required)) for (const k of schema.required) if (typeof k === 'string') out.add(k);
  for (const [k, v] of Object.entries(schema)) if (k !== 'enum' && k !== 'const') schemaNames(v, out, depth + 1);
  return out;
}

const NUMBER = '-?\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?';
const TYPES = '(?:null|boolean|object|array|number|string|integer)';
const SCHEMA_PHRASES: RegExp[] = [
  new RegExp(`^expected ${TYPES}(?:\\|${TYPES})*$`),
  /^not in enum$/, /^not equal to const$/, /^items not unique$/, /^allOf not satisfied$/, /^anyOf not satisfied$/, /^matches not$/,
  /^does not match pattern$/, /^false schema$/, /^oneOf matched \d+$/,
  /^(?:fewer|more) than \d+ items$/, /^(?:shorter|longer) than \d+$/, new RegExp(`^(?:below|above|not above|not below) ${NUMBER}$`),
];

export function safeSchemaMessage(detail: string, schema: J): { pointer?: string; message: string } {
  if (detail === 'deliverable is not valid JSON') return { message: 'the report is not valid JSON' };
  if (!detail.startsWith('schema: ')) return { message: GENERIC_SCHEMA };
  const names = schemaNames(schema);
  const added = detail.includes(': additional property ');
  let rest = detail.slice('schema: '.length);
  const segs: string[] = [];
  let node: J = schema;
  let stopped = false;
  for (let guard = 0; rest.startsWith('/') && guard < 256; guard++) {
    const props = isRecord(node) && isRecord(node.properties) ? Object.keys(node.properties).sort((x, y) => y.length - x.length) : [];
    const name = props.find((n) => rest.startsWith(`/${n}: `) && !rest.startsWith(`/${n}: additional property `));
    if (name !== undefined) {
      segs.push(seg(name));
      rest = rest.slice(name.length + 3);
      node = node.properties[name];
      continue;
    }
    const index = /^\/(\d{1,9}): /.exec(rest);
    const isArray = isRecord(node) && node.items !== undefined && node.properties === undefined && node.additionalProperties === undefined;
    if (index && isArray && !added) {
      segs.push(index[1]!);
      rest = rest.slice(index[0].length);
      node = node.items;
      continue;
    }
    segs.push('*');
    stopped = true;
    break;
  }
  const pointer = segs.length ? { pointer: `/${segs.join('/')}` } : {};
  let tail = stopped || added ? detail.slice(detail.lastIndexOf(': ') + 2) : rest;
  while (tail.startsWith('additional property ')) tail = tail.slice('additional property '.length);
  const missing = /^missing (.+)$/.exec(tail);
  let phrase: string;
  if (missing) phrase = names.has(missing[1]!) && NAME.test(missing[1]!) ? `missing ${missing[1]}` : 'missing a required property';
  else phrase = SCHEMA_PHRASES.some((p) => p.test(tail)) ? tail : GENERIC_SCHEMA;
  return { ...pointer, message: added ? `additional property: ${phrase}` : phrase };
}

function checkColumns(check: J): Set<string> {
  const out = new Set<string>();
  for (const k of ['column', 'keyColumn']) if (typeof check?.[k] === 'string') out.add(check[k]);
  if (Array.isArray(check?.columns)) for (const c of check.columns) if (typeof c === 'string') out.add(c);
  return out;
}
const HIDDEN = /^over the limit for [a-zA-Z]+(?:, [a-zA-Z]+)* \([a-zA-Z]+ \d+(?:, [a-zA-Z]+ \d+)*\)$/;
const PCT = '\\d+/\\d+';
const BPS = '\\d+ bps';
const TABLE_PHRASES: RegExp[] = [
  /^\d+ rows; expected \d+ to \d+$/, /^duplicate key at row \d+$/, /^row \d+ is not an ISO 8601 date$/,
  new RegExp(`^null ${PCT} exceeds ${BPS}$`), new RegExp(`^match ${PCT} below ${BPS}$`), new RegExp(`^reference match ${PCT} below ${BPS}$`),
  /^reference not available$/, /^reference bytes do not match the committed hash$/, /^reference is not valid UTF-8$/, /^reference contains Unicode tag characters$/,
  /^reference is \d+ bytes; the cap is \d+$/, /^csv_columns_exact needs a text\/csv deliverable, not [a-z]+\/[a-z0-9.+-]+$/,
  /^inconclusive: the check work budget for this delivery ran out$/, /^check could not be evaluated on this input$/,
  /^deliverable could not be read as a table$/,
];

export function safeCheckMessage(check: J, detail: string | undefined): { pointer?: string; message: string } {
  if (detail === undefined) return { message: GENERIC_CHECK };
  if (detail === 'inconclusive: the check work budget for this delivery ran out' || detail === 'check could not be evaluated on this input') return { message: detail };
  if (detail.startsWith('check invalid: ')) return { message: 'the check itself is invalid' };
  if (check?.type === 'json_schema') return safeSchemaMessage(detail, check.schema);
  if (check?.type === 'csv_columns_exact' && !detail.startsWith('csv_columns_exact needs')) return { message: 'the columns are not the agreed columns' };
  if (check?.type === 'hidden_characters_max') return { message: HIDDEN.test(detail) ? detail : GENERIC_CHECK };
  const notFound = /^column (.+) not found$/.exec(detail);
  if (notFound) return { message: checkColumns(check).has(notFound[1]!) && NAME.test(notFound[1]!) ? detail : 'a column the check names is not found' };
  return { message: TABLE_PHRASES.some((p) => p.test(detail)) ? detail : GENERIC_CHECK };
}

export function reasonOf(detail: RefusalDetail, acceptance: J): RefusalReason {
  const checksById = new Map<string, J>();
  for (const k of Array.isArray(acceptance?.deterministicChecks) ? acceptance.deterministicChecks : []) if (typeof k?.id === 'string') checksById.set(k.id, k);
  switch (detail.result) {
    case 'wrong_workspace':
    case 'files_not_added':
      return { stage: detail.result, message: STAGE_MESSAGE[detail.result], checks: [] };
    case 'wrong_scope':
      return { stage: 'wrong_scope', ...(typeof detail.scopeField === 'string' && NAME.test(detail.scopeField) ? { field: detail.scopeField } : {}), message: STAGE_MESSAGE.wrong_scope, checks: [] };
    case 'not_converted':
      return {
        stage: 'not_converted',
        ...(typeof detail.conversionField === 'string' && detail.conversionField !== '' ? { field: detail.conversionField } : {}),
        message: typeof detail.conversionSafe === 'string' ? detail.conversionSafe : 'the report mapping cannot convert the report',
        checks: [],
      };
    case 'not_salted':
      return { stage: 'not_salted', message: typeof detail.salt === 'string' && SALT_MESSAGES.includes(detail.salt) ? detail.salt : 'the salt cannot be added', checks: [] };
  }
  if (detail.refused) {
    const code = INTAKE_CODES.test(detail.refused.code) ? detail.refused.code : 'refused';
    return { stage: 'intake', code, message: 'intake refuses the report before any check runs', checks: [] };
  }
  const checks: CheckReason[] = detail.checks.map((f) => {
    const check = checksById.get(f.checkId);
    const { pointer, message } = f.outcome === 'open' ? { pointer: undefined, message: 'the check could not be decided within its work budget' } : safeCheckMessage(check, f.detail);
    return { checkId: check ? f.checkId : 'unknown', required: f.required === true, outcome: f.outcome === 'open' ? 'open' : 'fail', ...(pointer === undefined ? {} : { pointer }), message };
  });
  const open = checks.some((c) => c.outcome === 'open');
  return { stage: 'checks', message: open ? 'a check cannot be decided, so the deal would escalate' : 'an agreed check fails, so the adjudicator would reject the report and refund the buyer', checks };
}

export function reasonLine(r: RefusalReason): string {
  if (r.stage === 'checks') return `checks: ${r.checks.map((c) => `${c.outcome === 'open' ? 'OPEN' : 'FAIL'} ${c.checkId} (${c.required ? 'required' : 'optional'})${c.pointer ? ` ${c.pointer}` : ''}: ${c.message}`).join('; ')}`;
  return `${r.stage}${r.code ? ` ${r.code}` : ''}${r.field ? ` at ${r.field}` : ''}: ${r.message}`;
}
