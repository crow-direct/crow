import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type { FollowResult, FundResult, QuoteResult, VaultClient } from './runner.ts';
import type { Offer, Task } from './rules.ts';

type J = any; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface VaultBuyOptions {
  checkout: string;
  commit: string;
  env: Record<string, string>;
  credential?: (name: string) => string | undefined;
  log?: (line: string) => void;
  node?: string;
}

export function pinProblem(checkout: string, commit: string): string | null {
  const git = (args: string[]) => spawnSync('git', ['-C', checkout, ...args], { encoding: 'utf8' });
  const head = git(['rev-parse', 'HEAD']);
  if (head.status !== 0) return `${checkout} is not a git checkout of the vault client`;
  if (head.stdout.trim() !== commit) return `the vault client in ${checkout} is at ${head.stdout.trim().slice(0, 12)}, not the pinned ${commit.slice(0, 12)}`;
  if (git(['status', '--porcelain', '--untracked-files=no']).stdout.trim() !== '') return `the vault client in ${checkout} has local changes`;
  return null;
}

export function lastJson(stdout: string): J {
  for (const line of stdout.trim().split('\n').reverse()) {
    try {
      const v = JSON.parse(line);
      if (v && typeof v === 'object') return v;
    } catch {}
  }
  return null;
}

const QUOTE_STOP = [/^Stopped before funding: /, /^vault-buy approve 0x[0-9a-fA-F]{64} \d+$/];
export const quoteLog = (line: string): string | null => (QUOTE_STOP.some((re) => re.test(line.trim())) ? null : line);

const tail = (s: string, n = 400) => s.trim().split('\n').slice(-3).join(' ').replace(/[^\x20-\x7e]/g, '?').slice(-n);

export function vaultBuyClient(o: VaultBuyOptions): VaultClient {
  const run = (args: string[], extra: Record<string, string> = {}, shown: (line: string) => string | null = (l) => l): Promise<{ code: number | null; stdout: string; stderr: string }> => {
    const pin = pinProblem(o.checkout, o.commit);
    if (pin) return Promise.resolve({ code: 2, stdout: '', stderr: `${pin}: nothing is sent` });
    return new Promise((resolve) => {
      const child = spawn(o.node ?? process.execPath, ['--no-warnings', join(o.checkout, 'client/vault-buy.ts'), ...args], { env: { ...o.env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
        for (const l of d.toString().split('\n')) {
          const kept = l.trim() ? shown(l) : null;
          if (kept) o.log?.(kept.slice(0, 2000));
        }
      });
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  };
  return {
    async quote(task: Task, seller: string, scope: J, budget: bigint): Promise<QuoteResult> {
      const credential = task.quote.credentialEnv ? o.credential?.(task.quote.credentialEnv) : undefined;
      if (task.quote.credentialEnv && !credential) return { ok: false, reason: `the task needs ${task.quote.credentialEnv} in the runner's environment: nothing was asked` };
      const r = await run([task.quote.url, JSON.stringify(scope), budget.toString(), ...(task.quote.defaults ? [task.quote.defaults] : [])], { CROW_SELLER: seller, ...(credential ? { CROW_QUOTE_CREDENTIAL: credential } : {}) }, quoteLog);
      const j = lastJson(r.stdout);
      if ((r.code === 3 && j?.approval === 'needed') || (r.code === 1 && j?.approval === 'over-budget')) {
        const check = j.vault?.check ?? {};
        return { ok: true, offer: j as Offer, vaultAllows: check.allows === true, ...(check.said ? { vaultSaid: String(check.said) } : {}) };
      }
      return { ok: false, reason: `vault-buy exited ${r.code}: ${tail(r.stderr)}` };
    },
    async fund(commitmentId: string, max: bigint): Promise<FundResult> {
      const r = await run(['approve', commitmentId, max.toString(), '--stop-after-funding']);
      const j = lastJson(r.stdout);
      if (r.code === 0 && j?.funded === true) return { ok: true, tx: String(j.tx) };
      if (r.code === 5 && j?.refused) return { ok: false, refused: String(j.refused), said: String(j.said ?? '') };
      return { ok: false, refused: r.code === 5 ? 'refused' : 'error', said: `vault-buy exited ${r.code}: ${tail(r.stderr)}` };
    },
    async limits(): Promise<J> {
      const r = await run(['limits']);
      return lastJson(r.stdout) ?? { error: `vault-buy exited ${r.code}: ${tail(r.stderr)}` };
    },
    async follow(commitmentId: string): Promise<FollowResult> {
      const r = await run(['resume', commitmentId]);
      const j = lastJson(r.stdout);
      if (!j?.outcome) return { outcome: `not followed: vault-buy exited ${r.code}: ${tail(r.stderr)}` };
      return { outcome: String(j.outcome), ...(j.saved?.work ? { work: String(j.saved.work) } : {}), ...(j.transactions ? { transactions: j.transactions } : {}) };
    },
  };
}
