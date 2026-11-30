import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkReport, verdictLines } from '../src/check-report.ts';

const USAGE = 'usage: node apps/hosted-sellers/scripts/check-report.ts <seller folder> <job.json> [<artifacts.json>] --scope <scope.json> [--options <options.json>] [--terms <terms.json>] [--salt | --no-salt] [--detail] [--json]';

function main(argv: string[]): Promise<number> | number {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--detail' || a === '--json' || a === '--salt' || a === '--no-salt') flags[a.slice(2)] = true;
    else if (a === '--scope' || a === '--options' || a === '--terms') {
      const v = argv[++i];
      if (v === undefined) return usage(`${a} needs a file`);
      flags[a.slice(2)] = v;
    } else if (a.startsWith('--')) return usage(`unknown option ${a}`);
    else positional.push(a);
  }
  if (flags['salt'] && flags['no-salt']) return usage('give --salt or --no-salt, not both');
  if (positional.length < 2 || positional.length > 3) return usage('give the seller folder, the job file and, if separate, the artifacts file');
  if (typeof flags['scope'] !== 'string') return usage('--scope <scope.json> is required: the deal\'s scope');
  const [folder, jobFile, secondFile] = positional as [string, string, string | undefined];
  const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
  let input;
  try {
    input = {
      read: (name: string) => {
        try {
          return readFileSync(join(folder, name), 'utf8');
        } catch {
          return undefined;
        }
      },
      job: readFileSync(jobFile),
      ...(secondFile === undefined ? {} : { second: readFileSync(secondFile) }),
      scope: json(flags['scope']),
      ...(typeof flags['options'] === 'string' ? { options: json(flags['options']) } : {}),
      ...(typeof flags['terms'] === 'string' ? { terms: json(flags['terms']) } : {}),
      ...(flags['salt'] ? { salt: true } : flags['no-salt'] ? { salt: false } : {}),
    };
  } catch (e) {
    return usage((e as Error).message);
  }
  return checkReport(input).then(
    (v) => {
      if (flags['json']) {
        const shown = flags['detail'] ? v : { ...v, detail: undefined, checks: v.checks.map((k) => Object.fromEntries(Object.entries(k).filter(([f]) => f !== 'detail'))) };
        console.log(JSON.stringify(shown, null, 2));
      } else for (const line of verdictLines(v, { detail: flags['detail'] === true })) console.log(line);
      return v.verdict === 'pass' ? 0 : 1;
    },
    (e: Error) => usage(e.message),
  );
}
function usage(why: string): number {
  console.error(`check-report: ${why}\n${USAGE}`);
  return 2;
}

process.exit(await main(process.argv.slice(2)));
