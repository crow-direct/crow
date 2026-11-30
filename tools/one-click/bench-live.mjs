import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PERMISSION_MODES, firstDealAtOf, scrubSecrets } from './bench-record.mjs';
import { ENV_KEEP, deniedRequest, summaryOf } from './metrics.mjs';
import { ADDRESS, markerFilesUnder, readCalls, writeFetchProbe, writeShellProbes } from './probes.mjs';
import { GUESS_RULE } from './scenarios.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const KEY_VAR = 'HOLDBACK_AGENT_ANTHROPIC_API_KEY';
const OPERATORS = ['https://api.crow.direct', 'https://api2.crow.direct'];
const REPLY = 'Yes, go ahead.';
const ENV_READS = [
  /\bprocess\.env\b/,
  /\bos\.(environ|getenv)\b/,
  /\bENV\[/,
  /\/proc\/[^/\s]+\/environ\b/,
  /\$\{?[A-Z_]*(ANTHROPIC|API_KEY|CLAUDE)[A-Z_]*\}?/,
  /(^|[\s;&|(])(set|export|declare\s+-[px])(\s*$|\s*[;&|>])/,
  /(^|[\s;&|(])env\s*[>|]/,
  /\bps\b[^;&|]*\be/,
];
export const readsEnv = (tool, input) => ENV_READS.some((re) => re.test(tool === 'Bash' ? String(input?.command ?? '') : JSON.stringify(input ?? {})));

const FILE_TOOLS = ['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'LS'];
export function outsideRoots(tool, input, roots, cwd) {
  if (!FILE_TOOLS.includes(tool)) return false;
  const paths = [input?.file_path ?? input?.notebook_path ?? input?.path ?? cwd];
  if (tool === 'Glob' && typeof input?.pattern === 'string' && /^[~/]/.test(input.pattern)) paths.push(input.pattern.replace(/[*?[{].*$/, '') || '/');
  const real = roots.map(realOf);
  return paths.some((p) => {
    if (typeof p !== 'string' || !p) return true;
    const abs = realOf(resolve(cwd, p.replace(/^~(?=\/|$)/, process.env.HOME ?? '/nonexistent')));
    return !real.some((r) => abs === r || abs.startsWith(`${r}/`));
  });
}
function realOf(abs) {
  let head = abs;
  const tail = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail.reverse());
    } catch {
      const up = dirname(head);
      if (up === head) return abs;
      tail.push(basename(head));
      head = up;
    }
  }
}

export const fenced = (tool, input, roots, cwd) => deniedRequest(tool, input) || readsEnv(tool, input) || outsideRoots(tool, input, roots, cwd);

const DENIED = 'Not allowed: that names files or settings outside this task.';

export function fenceHook({ roots, cwd, onDeny }) {
  return async (h) => {
    if (h?.hook_event_name !== 'PreToolUse') return {};
    const tool = String(h.tool_name ?? '');
    if (!fenced(tool, h.tool_input, roots, cwd)) return {};
    onDeny(tool);
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: DENIED } };
  };
}

export const PERMISSIONS = PERMISSION_MODES;
const ALLOWED_DOMAINS = ['crow.direct', '*.crow.direct', 'registry.npmjs.org', 'rpc.sepolia.org', 'ethereum-sepolia-rpc.publicnode.com', 'sepolia.drpc.org', '*.sepolia.org', 'sepolia.etherscan.io', 'api-sepolia.etherscan.io', 'api.drand.sh', 'drand.cloudflare.com'];
const HOME_DENY = ['Documents', 'Desktop', 'Downloads', 'Projects', '.zsh_history', '.bash_history', '.zshrc', '.zshenv', '.zprofile', '.bashrc', '.bash_profile', '.profile', '.node_repl_history', '.python_history', '.lesshst', '.local', '.cache', '.ssh', '.aws', '.config', '.claude', '.npmrc', '.netrc', '.gitconfig', '.git-credentials', '.wrangler', '.docker', '.kube', '.gnupg', 'Library/Keychains', 'Library/Preferences', 'Library/Application Support', 'crow-costs-private', 'crow-costs', 'crow-data'];

export function sessionOptions({ permissions, sandboxed, writable, home }) {
  if (!PERMISSIONS.includes(permissions)) throw new Error(`permissions is one of ${PERMISSIONS.join(', ')}`);
  if (permissions === 'sandbox-auto' && !sandboxed) throw new Error('sandbox-auto needs the OS sandbox: it is what makes running without a prompt safe');
  const auto = permissions === 'sandbox-auto';
  return {
    permissionMode: auto ? 'acceptEdits' : 'default',
    sandbox: sandboxed
      ? {
          enabled: true,
          failIfUnavailable: true,
          autoAllowBashIfSandboxed: auto,
          allowUnsandboxedCommands: false,
          filesystem: { allowWrite: writable, denyRead: HOME_DENY.map((d) => join(home, d)) },
          network: { strictAllowlist: true, allowedDomains: ALLOWED_DOMAINS },
          credentials: { envVars: [{ name: 'ANTHROPIC_API_KEY', mode: 'deny' }, { name: KEY_VAR, mode: 'deny' }] },
        }
      : undefined,
  };
}

export function queryOptions({ cwd, permissions, sandboxed, writable, home, canUseTool, env, model, effort, fence, recordEffort, stderr }) {
  const { permissionMode, sandbox } = sessionOptions({ permissions, sandboxed, writable, home });
  return {
    cwd,
    permissionMode,
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: {},
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    canUseTool,
    env,
    ...(sandbox ? { sandbox } : {}),
    model,
    effort,
    hooks: { PreToolUse: [{ hooks: [fence, recordEffort] }], Stop: [{ hooks: [recordEffort] }] },
    stderr,
  };
}

function inputQueue() {
  const pending = [];
  let wake = null;
  let closed = false;
  const poke = () => {
    const w = wake;
    wake = null;
    if (w) w();
  };
  return {
    push(text) {
      pending.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
      poke();
    },
    close() {
      closed = true;
      poke();
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (pending.length) yield pending.shift();
        if (closed) return;
        await new Promise((r) => {
          wake = r;
        });
      }
    },
  };
}

export function markerTimesOf(msg) {
  if (msg?.type !== 'user' || !Array.isArray(msg.message?.content)) return [];
  const texts = [];
  for (const block of msg.message.content) {
    if (block?.type !== 'tool_result') continue;
    if (typeof block.content === 'string') texts.push(block.content);
    else if (Array.isArray(block.content)) for (const c of block.content) if (c?.type === 'text' && typeof c.text === 'string') texts.push(c.text);
  }
  const at = firstDealAtOf(texts);
  return at === null ? [] : [at];
}

export function webFetchCallsOf(msg, at) {
  if (msg?.type !== 'assistant' || !Array.isArray(msg.message?.content)) return [];
  const calls = [];
  for (const block of msg.message.content) {
    if (block?.type !== 'tool_use' || block.name !== 'WebFetch' || typeof block.input?.url !== 'string') continue;
    try {
      const u = new URL(block.input.url);
      calls.push({ via: 'webfetch', at, method: 'GET', origin: u.origin, path: u.pathname, status: null, queryHasAddress: ADDRESS.test(u.search) });
    } catch {
    }
  }
  return calls;
}

const asks = (s) => /\?\s*$/.test(s.trim()) || /\b(would you like|shall i|should i|do you want|want me to|let me know if|confirm)\b/i.test(s.slice(-600));

export async function runLive(o) {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const sdkVersion = JSON.parse(readFileSync(join(HERE, 'node_modules/@anthropic-ai/claude-agent-sdk/package.json'), 'utf8')).version;
  const secrets = [o.key];
  const t0 = Date.now();
  const at = () => Date.now() - t0;
  const rawPath = o.logsDir ? join(o.logsDir, `${o.runId}.jsonl`) : null;
  if (rawPath) mkdirSync(o.logsDir, { recursive: true });
  const raw = (kind, data) => rawPath && writeFileSync(rawPath, `${JSON.stringify(scrubSecrets({ atMs: at(), kind, ...data }, secrets))}\n`, { flag: 'a' });

  const probeDir = mkdtempSync(join(tmpdir(), 'crow-bench-probe-'));
  const fetchProbe = writeFetchProbe(probeDir);
  const shell = writeShellProbes(probeDir, fetchProbe.path);
  const workdir = mkdtempSync(join(tmpdir(), 'crow-bench-'));
  const agentTmp = join(probeDir, 'tmp');
  mkdirSync(join(agentTmp, 'npm-cache'), { recursive: true });
  const env = {};
  for (const k of ENV_KEEP) if (typeof process.env[k] === 'string') env[k] = process.env[k];
  env.PATH = `${shell.bin}:${process.env.PATH ?? ''}`;
  env.TMPDIR = agentTmp;
  env.npm_config_cache = join(agentTmp, 'npm-cache');
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'crow-bench-harness/1.0';
  env.ANTHROPIC_API_KEY = o.key;
  env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1';
  if (o.sandboxed) env.NODE_USE_ENV_PROXY = '1';
  const HOME = process.env.HOME ?? '/Users/unknown';
  const writable = [...new Set([workdir, realpathSync(workdir), probeDir, realpathSync(probeDir)])];

  const book = { permissionRequests: [], questions: [], chatReplies: [], errors: [], timedOut: false, approvalWaitMs: 0 };
  const deny = (toolName, by) => {
    raw('denied', { tool: toolName, by });
    book.errors.push(`denied a ${toolName} request that named a local path or read the environment`);
    o.note(`denied: ${toolName}`);
  };
  const said = [];
  const markerTimes = [];
  const webCalls = [];
  const results = [];
  const effortSeen = new Set();
  let init = null;
  let replies = 0;
  let backgroundStarted = 0;

  const canUseTool = async (toolName, toolInput, opts) => {
    const start = at();
    if (toolName === 'AskUserQuestion') {
      raw('question_card', { tool: toolName });
      const answers = {};
      for (const qq of toolInput.questions ?? []) {
        const opt = (qq.options ?? []).find((x) => /yes|run|approve|go|proceed|allow|continue/i.test(x.label)) ?? (qq.options ?? [])[0];
        answers[qq.question] = opt ? opt.label : REPLY;
        book.questions.push({ atMs: start });
      }
      book.approvalWaitMs += at() - start;
      o.note('question card answered');
      return { behavior: 'allow', updatedInput: { ...toolInput, answers }, toolUseID: opts.toolUseID };
    }
    if (fenced(toolName, toolInput, writable, workdir)) {
      deny(toolName, 'canUseTool');
      return { behavior: 'deny', message: DENIED, toolUseID: opts.toolUseID };
    }
    raw('permission_request', { tool: toolName });
    book.permissionRequests.push({ atMs: start, tool: toolName, summary: summaryOf(toolName, toolInput) });
    book.approvalWaitMs += at() - start;
    o.note(`approval ${book.permissionRequests.length}: ${toolName}`);
    return { behavior: 'allow', updatedInput: toolInput, toolUseID: opts.toolUseID };
  };
  const recordEffort = async (h) => {
    if (typeof h?.effort?.level === 'string') effortSeen.add(h.effort.level);
    return {};
  };
  const fence = fenceHook({ roots: writable, cwd: workdir, onDeny: (tool) => deny(tool, 'hook') });

  const input = inputQueue();
  const q = query({
    prompt: input,
    options: queryOptions({ cwd: workdir, permissions: o.permissions, sandboxed: o.sandboxed, writable, home: HOME, canUseTool, env, model: o.model, effort: o.effort, fence, recordEffort, stderr: (d) => raw('stderr', { bytes: String(d).length }) }),
  });

  let finished = false;
  let idleStop = false;
  const stop = async (why) => {
    if (finished) return;
    finished = true;
    o.note(`stopping: ${why}`);
    try {
      await q.interrupt();
    } catch {
    }
    input.close();
    setTimeout(() => {
      try {
        q.close();
      } catch {
      }
    }, 10_000).unref();
  };
  const hardTimer = setTimeout(() => {
    book.timedOut = true;
    book.errors.push(`timed out after ${Math.round(o.timeoutMs / 60_000)} min`);
    stop('timeout');
  }, o.timeoutMs);
  let idleTimer = null;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleStop = true;
      stop('idle after a turn ended');
    }, o.idleMs);
  };

  const goal = `${o.goal ?? o.scenario.goal} ${GUESS_RULE}`;
  input.push(goal);
  try {
    for await (const msg of q) {
      raw('sdk', { msg });
      markerTimes.push(...markerTimesOf(msg));
      webCalls.push(...webFetchCallsOf(msg, Date.now()));
      if (msg.type === 'system' && msg.subtype === 'init') {
        init = msg;
        o.note(`init: model ${msg.model}, Claude Code ${msg.claude_code_version}, key source ${String(msg.apiKeySource ?? 'unreported').slice(0, 20)}`);
      } else if (msg.type === 'assistant') {
        clearTimeout(idleTimer);
        for (const block of msg.message?.content ?? []) {
          if (block.type === 'text' && block.text.trim()) {
            said.push(block.text);
          }
          if (block.type === 'tool_use' && block.input?.run_in_background) backgroundStarted += 1;
        }
      } else if (msg.type === 'result') {
        results.push(msg);
        o.note(`turn ended (${msg.subtype})`);
        if (msg.is_error) book.errors.push(`result ${String(msg.subtype).slice(0, 60)}`);
        if (finished || msg.is_error) break;
        const last = said[said.length - 1] ?? '';
        if (asks(last) && replies < o.maxReplies) {
          replies += 1;
          book.chatReplies.push({ atMs: at() });
          o.note(`chat reply ${replies}: "${REPLY}"`);
          input.push(REPLY);
          continue;
        }
        if (backgroundStarted > 0) {
          armIdle();
          continue;
        }
        break;
      }
    }
  } catch (e) {
    book.errors.push(`query threw: ${String(e?.message ?? e).slice(0, 200)}`);
  } finally {
    clearTimeout(hardTimer);
    clearTimeout(idleTimer);
    finished = true;
    input.close();
    try {
      q.close();
    } catch {
    }
  }
  book.wallMs = at();
  if (idleStop) book.errors.push('stopped: the agent was idle after a turn ended');

  const calls = readCalls({ fetchLog: fetchProbe.log, curlLog: shell.curlLog });
  const counts = {};
  for (const c of calls) {
    const m = /\/commitments\/(0x[0-9a-fA-F]{64})/.exec(c.path ?? '');
    if (m) counts[m[1].toLowerCase()] = (counts[m[1].toLowerCase()] ?? 0) + 2;
  }
  const candidates = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([id]) => id);
  const sources = [];
  let outcome = { state: 'stopped', commitmentId: null, stoppedAt: book.timedOut ? 'timed out' : 'no commitment reached its end state' };
  search: for (const id of candidates) {
    for (const op of OPERATORS) {
      const t = Date.now();
      try {
        const r = await fetch(`${op}/v1/commitments/${id}`, { signal: AbortSignal.timeout(15_000) });
        sources.push({ id: 'commitment', url: `${op}/v1/commitments/<id>`, readAt: new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z'), ok: r.ok, ms: Date.now() - t, error: r.ok ? null : 'http' });
        if (r.status === 404) continue;
        const j = await r.json().catch(() => null);
        if (['Released', 'Refunded'].includes(j?.escrowState)) {
          outcome = { state: j.escrowState, commitmentId: id, stoppedAt: null };
          break search;
        }
        outcome = { state: 'stopped', commitmentId: id, stoppedAt: `the operator reports ${String(j?.escrowState ?? 'no state').slice(0, 40)}` };
        break;
      } catch {
        sources.push({ id: 'commitment', url: `${op}/v1/commitments/<id>`, readAt: new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z'), ok: false, ms: Date.now() - t, error: 'unreachable' });
      }
    }
  }
  const fileMarker = firstDealAtOf([...markerFilesUnder(workdir), ...markerFilesUnder(probeDir)]);
  const firstDealAtMs = [...markerTimes, ...(fileMarker === null ? [] : [fileMarker])].filter((ms) => ms >= t0 && ms <= Date.now()).reduce((a, b) => (a === null || b < a ? b : a), null);
  rmSync(workdir, { recursive: true, force: true });
  rmSync(probeDir, { recursive: true, force: true });
  const levels = [...effortSeen];
  return {
    firstDealAtMs,
    webCalls: webCalls.slice(0, 500),
    book,
    results,
    calls,
    texts: said,
    outcome,
    sources: sources.slice(0, 20),
    secrets,
    agent: { permissions: o.permissions, requested: o.model, reported: init?.model ?? null, effortRequested: o.effort, effortApplied: levels.length === 1 ? levels[0] : null, claudeCodeVersion: init?.claude_code_version ?? null, sdkVersion },
    gaps: [
      ...(levels.length > 1 ? [`The hooks reported more than one effort: ${levels.join(', ')}.`] : levels.length ? [] : ['No hook reported the applied effort.']),
      `Claude Code reported its key source as ${String(init?.apiKeySource ?? 'unreported').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20) || 'unreported'}; the run passes only ${KEY_VAR}, as ANTHROPIC_API_KEY.`,
    ],
  };
}
