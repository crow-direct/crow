// The always-on runner's heartbeat (T-659). crow-heartbeat.timer runs it every minute. It checks that the secrets
// are loaded, the Slack app runs, its socket is connected and the resume service has not failed. A problem older
// than CROW_HEARTBEAT_MINUTES posts once to #alerts through CROW_ALERTS_WEBHOOK, again every hour while it lasts,
// and once more when everything is back. Without a webhook the alert stays in the journal. It never reads a secret
// but the webhook, and never prints it.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

export const UNITS = Object.freeze({
  'crow-secrets.service': { name: 'the secrets loader', mustRun: true },
  'crow-slack.service': { name: "Crow's Slack app", mustRun: true },
  'crow-procure-resume.service': { name: 'the runner (resume after restart)', mustRun: false },
});
const REMIND_MS = 60 * 60 * 1000;
const WEBHOOK = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+$/;

/** The problem a unit's `systemctl show` fields describe, or null. */
export function unitProblem(unit, show) {
  const u = UNITS[unit];
  const state = show.ActiveState ?? 'unknown';
  const sub = show.SubState ?? '';
  if (u.mustRun) return state === 'active' ? null : `${u.name} is not running (${state}${sub && sub !== state ? `, ${sub}` : ''})`;
  if (state === 'failed' || sub === 'auto-restart') return `${u.name} keeps failing (${state}, ${sub})`;
  return null;
}

/** Whether the socket is down, from the Slack app's own log lines since its current start, oldest first. */
export function socketDown(messages) {
  let down = true;
  for (const m of messages) {
    if (/socket: connected$/.test(m)) down = false;
    else if (/socket: (could not open a connection|Slack asked to reconnect)/.test(m) || /Slack app started/.test(m)) down = true;
  }
  return down;
}

/** One step: the new state and the posts to make. Each problem is {key, text}; its key keeps the time first seen. */
export function step(state, problems, now, minutes) {
  const seen = {};
  for (const p of problems) seen[p.key] = state.problems?.[p.key] ?? now;
  const overdue = problems.filter((p) => now - seen[p.key] >= minutes * 60_000);
  const next = { problems: seen, alerting: Boolean(state.alerting), lastPost: state.lastPost ?? 0 };
  const posts = [];
  const lines = overdue.map((p) => `• ${p.text}, for ${Math.floor((now - seen[p.key]) / 60_000)} min`).join('\n');
  if (overdue.length && !next.alerting) {
    posts.push(`down: ${lines}`);
    Object.assign(next, { alerting: true, lastPost: now });
  } else if (overdue.length && now - next.lastPost >= REMIND_MS) {
    posts.push(`still down: ${lines}`);
    next.lastPost = now;
  } else if (!overdue.length && next.alerting) {
    posts.push('back: every service runs and the Slack socket is connected.');
    Object.assign(next, { alerting: false, lastPost: now });
  }
  return { state: next, posts };
}

function show(unit) {
  const out = execFileSync('systemctl', ['show', unit, '--timestamp=unix', '-p', 'ActiveState,SubState,ActiveEnterTimestamp'], { encoding: 'utf8' });
  return Object.fromEntries(out.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

function slackLines(sinceUnix) {
  const out = execFileSync('journalctl', ['-u', 'crow-slack.service', '--since', `@${sinceUnix}`, '-o', 'json', '--output-fields=MESSAGE', '--no-pager', '-g', 'socket: |Slack app started'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l).MESSAGE; } catch { return null; } }).filter((m) => typeof m === 'string');
}

export async function main(env = process.env, now = Date.now()) {
  const dir = env.STATE_DIRECTORY || '/var/lib/crow-heartbeat';
  const file = join(dir, 'state.json');
  const minutes = Number(env.CROW_HEARTBEAT_MINUTES) > 0 ? Number(env.CROW_HEARTBEAT_MINUTES) : 5;
  let state = {};
  try { state = JSON.parse(readFileSync(file, 'utf8')); } catch {}
  const problems = [];
  for (const unit of Object.keys(UNITS)) {
    const s = show(unit);
    const p = unitProblem(unit, s);
    if (p) problems.push({ key: unit, text: p });
    if (unit === 'crow-slack.service' && !p) {
      const since = Number(String(s.ActiveEnterTimestamp ?? '').replace('@', '')) || Math.floor(now / 1000) - 3600;
      if (socketDown(slackLines(since))) problems.push({ key: 'socket', text: "the Slack app's socket to Slack is not connected" });
    }
  }
  const r = step(state, problems, now, minutes);
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(r.state));
  renameSync(`${file}.tmp`, file);
  const hook = env.CROW_ALERTS_WEBHOOK ?? '';
  for (const p of r.posts) {
    const text = `Crow runner ${hostname()}: ${p}\nLogs: journalctl -u crow-slack -u crow-secrets -u crow-procure-resume -n 100`;
    if (!hook) { console.log(`heartbeat: no alerts webhook is set, so this alert stays here: ${text}`); continue; }
    if (!WEBHOOK.test(hook)) { console.log(`heartbeat: CROW_ALERTS_WEBHOOK is not a Slack incoming webhook address, so nothing was posted: ${text}`); continue; }
    const res = await fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }).catch((e) => ({ ok: false, status: String(e.message).slice(0, 80) }));
    console.log(res.ok ? `heartbeat: posted to #alerts: ${p.split('\n')[0]}` : `heartbeat: could not post to #alerts (${res.status}): ${text}`);
  }
  return r;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => { console.error(`heartbeat: ${String(e.message).slice(0, 300)}`); process.exit(1); });
}
