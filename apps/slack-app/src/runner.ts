import { spawn } from 'node:child_process';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface RunnerResult {
  code: number;
  lines: J[];
  stderr: string;
  stdout: Buffer;
}

export type Runner = (args: string[], o?: { stdin?: string; onLine?: (line: J) => void }) => Promise<RunnerResult>;

export function spawnRunner(command: string[]): Runner {
  return (args, o = {}) => new Promise((resolve) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SLACK_')));
    const child = spawn(command[0]!, [...command.slice(1), ...args], { stdio: ['pipe', 'pipe', 'pipe'], env });
    const out: Buffer[] = [];
    let partial = '';
    let stderr = '';
    const lines: J[] = [];
    child.stdout.on('data', (d: Buffer) => {
      out.push(d);
      partial += d.toString('utf8');
      let i: number;
      while ((i = partial.indexOf('\n')) >= 0) {
        const raw = partial.slice(0, i);
        partial = partial.slice(i + 1);
        if (!raw.startsWith('{')) continue;
        try {
          const line = JSON.parse(raw);
          lines.push(line);
          o.onLine?.(line);
        } catch {}
      }
    });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    child.on('close', (code) => resolve({ code: code ?? 1, lines, stderr: stderr.slice(-4000), stdout: Buffer.concat(out) }));
    child.stdin.end(o.stdin ?? '');
  });
}
