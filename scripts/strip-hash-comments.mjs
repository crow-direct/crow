import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

export const KEEP_HASH = [
  ['shebang', (line, i) => i === 0 && line.startsWith('#!')],
  ['cloud-init header', (line, i) => i === 0 && line.startsWith('#cloud-config')],
  ['shellcheck directive', (line) => /^\s*#\s*shellcheck\s/.test(line)],
  ['encoding or type directive', (line, i) => i < 2 && /^#.*(coding[:=]|-\*-)/.test(line)],
];

const keepReason = (line, i) => KEEP_HASH.find(([, f]) => f(line, i))?.[0] ?? null;
const isComment = (line) => /^\s*#/.test(line);

function dropLines(lines, drop) {
  const out = [];
  let removed = false;
  lines.forEach((line, i) => {
    if (drop.has(i)) {
      removed = true;
      return;
    }
    if (line.trim() === '' && removed && (out.length === 0 || out[out.length - 1].trim() === '')) return;
    removed = false;
    out.push(line);
  });
  while (out.length > 1 && out[out.length - 1] === '' && out[out.length - 2].trim() === '') out.splice(out.length - 2, 1);
  return out;
}

export function stripShell(text, { keepLines = new Set() } = {}) {
  const lines = text.split('\n');
  const drop = new Set();
  const kept = [];
  let heredoc = null;
  lines.forEach((line, i) => {
    if (heredoc) {
      if (line.replace(/^\t+/, '') === heredoc) heredoc = null;
      return;
    }
    const h = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(line.replace(/#.*$/, ''));
    if (h) heredoc = h[1];
    if (!isComment(line)) return;
    const reason = keepLines.has(i + 1) ? 'usage text the script points to' : keepReason(line, i);
    if (reason) kept.push({ line: i + 1, reason });
    else drop.add(i);
  });
  if (heredoc) throw new Error(`an unterminated heredoc ${heredoc}`);
  return { text: dropLines(lines, drop).join('\n'), removed: drop.size, kept };
}

export function stripToml(text) {
  if (/"""|'''/.test(text)) throw new Error('multi-line strings: not handled');
  const lines = text.split('\n');
  const drop = new Set(lines.flatMap((l, i) => (isComment(l) && !keepReason(l, i) ? [i] : [])));
  return { text: dropLines(lines, drop).join('\n'), removed: drop.size, kept: [] };
}

let yamlLib;
export function yaml() {
  if (!yamlLib) {
    const dir = readdirSync(join(root, 'node_modules/.pnpm')).find((d) => /^yaml@2\./.test(d));
    yamlLib = createRequire(join(root, 'node_modules/.pnpm', dir, 'node_modules/yaml/package.json'))('yaml');
  }
  return yamlLib;
}
const parsed = (text) => JSON.stringify(yaml().parseAllDocuments(text).map((d) => d.toJS()));

export function stripYaml(text) {
  const want = parsed(text);
  const lines = text.split('\n');
  const drop = new Set();
  const kept = [];
  lines.forEach((line, i) => {
    if (!isComment(line)) return;
    const reason = keepReason(line, i);
    if (reason) return kept.push({ line: i + 1, reason });
    const trial = lines.filter((_, j) => j !== i).join('\n');
    if (parsed(trial) === want) drop.add(i);
    else kept.push({ line: i + 1, reason: 'part of a block scalar (a run script\'s text)' });
  });
  const out = dropLines(lines, drop);
  const result = out.join('\n');
  if (parsed(result) !== want) throw new Error('the parsed YAML changed');
  return { text: result, removed: drop.size, kept };
}

const PY = String.raw`
import ast, io, sys, tokenize
src = open(sys.argv[1]).read()
toks = list(tokenize.generate_tokens(io.StringIO(src).readline))
lines = src.split('\n')
drop_lines, cuts = set(), {}
for t in toks:
    if t.type != tokenize.COMMENT: continue
    row, col = t.start
    line = lines[row - 1]
    if row == 1 and line.startswith('#!'): continue
    if line[:col].strip() == '': drop_lines.add(row - 1)
    else: cuts[row - 1] = col
out = []
for i, line in enumerate(lines):
    if i in drop_lines: continue
    if i in cuts: line = line[:cuts[i]].rstrip()
    out.append(line)
res = []
for i, line in enumerate(out):
    if line.strip() == '' and res and res[-1].strip() == '': continue
    res.append(line)
text = '\n'.join(res)
assert ast.dump(ast.parse(src)) == ast.dump(ast.parse(text)), 'the Python syntax tree changed'
sys.stdout.write(text)
sys.stderr.write(str(len(drop_lines) + len(cuts)))
`;

export function stripPython(file) {
  const r = spawnSync('python3', ['-I', '-c', PY, file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return { text: r.stdout, removed: Number(r.stderr), kept: [{ line: 1, reason: 'shebang' }] };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const keepArg = args.find((a) => a.startsWith('--keep='));
  const keep = new Map((keepArg ? keepArg.slice(7).split(';') : []).map((s) => {
    const [file, range] = s.split(':');
    const [a, b] = range.split('-').map(Number);
    return [file, new Set(Array.from({ length: b - a + 1 }, (_, k) => a + k))];
  }));
  const report = [];
  for (const file of args.filter((a) => !a.startsWith('--'))) {
    const before = readFileSync(file, 'utf8');
    const r = file.endsWith('.sh') ? stripShell(before, { keepLines: keep.get(file) }) : file.endsWith('.toml') ? stripToml(before) : /\.ya?ml$/.test(file) ? stripYaml(before) : file.endsWith('.py') ? stripPython(file) : null;
    if (!r) throw new Error(`${file}: no stripper for this kind of file`);
    report.push({ file, bytesBefore: Buffer.byteLength(before), bytesAfter: Buffer.byteLength(r.text), removed: r.removed, kept: r.kept });
    if (!check && r.text !== before) writeFileSync(file, r.text);
  }
  console.log(JSON.stringify(report, null, 2));
}
