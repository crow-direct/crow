import { relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const declared = (key: 'crowEntry' | 'crowCommands'): unknown => (Object.hasOwn(globalThis, key) ? (globalThis as Record<string, unknown>)[key] : undefined);

export function isMain(metaUrl: string, name: string): boolean {
  const entry = declared('crowEntry');
  if (entry !== undefined) return entry === name;
  return Boolean(process.argv[1]) && metaUrl === pathToFileURL(process.argv[1]!).href;
}

const sh = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

export function command(name: string, from: string): string {
  const named = declared('crowCommands');
  if (named !== null && typeof named === 'object' && Object.hasOwn(named, name) && typeof (named as Record<string, unknown>)[name] === 'string') return (named as Record<string, string>)[name]!;
  if (declared('crowEntry') !== undefined) return `node examples/${name}.ts`;
  return `node ${sh(relative(process.cwd(), fileURLToPath(new URL(`./${name}.ts`, from))))}`;
}
