// Rewrites the Mac's files for the always-on runner (T-659). Neither file holds a secret.
//   node server-config.mjs slack <config.json>                         Crow's Slack app config, for the server
//   node server-config.mjs agent <agent.json> <vault dir> [<deployment>] the agent file, with the server's paths
import { readFileSync } from 'node:fs';

export const AGENT_DIR = '/srv/crow/agent';
export const RUNNER = Object.freeze(['sudo', '-n', '-u', 'crow-runner', '/usr/local/lib/crow/procure.sh']);

/** The Slack app's config on the server: the server's runner and folder; the owner signer and seller tool stay off. */
export function slackConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('the Slack app config is not a JSON object');
  if (typeof raw.teamId !== 'string') throw new Error('the Slack app config has no teamId');
  const out = { ...raw, folder: AGENT_DIR, runner: [...RUNNER] };
  const notes = [];
  if (out.owner !== undefined) {
    delete out.owner;
    notes.push('Vault changes from Slack (show limits, set limits, add seller) stay off on the server: the owner key never goes there. Until the passkey approvals (row N269), make them on the Mac with tools/procure/owner.ts.');
  }
  if (out.seller !== undefined) {
    delete out.seller;
    notes.push('The seller half stays off on the server: its tool runs elsewhere. Add it back when the seller tool has a server address.');
  }
  return { config: out, notes };
}

/** agent.json on the server: the vault client's folder there, and the deployment file if one came with it. */
export function agentFile(raw, vaultDir, deployment) {
  if (!raw || typeof raw !== 'object' || raw.version !== 1) throw new Error('agent.json is not a version 1 agent file');
  if (!/^[0-9a-f]{40}$/.test(String(raw.vaultClient?.commit ?? ''))) throw new Error('agent.json pins no vault client commit');
  if (!vaultDir.startsWith('/')) throw new Error('the vault client folder is an absolute path');
  const out = { ...raw, vaultClient: { dir: vaultDir, commit: raw.vaultClient.commit } };
  if (raw.deployment !== undefined) {
    if (!deployment) throw new Error('agent.json names a deployment file, and none came with it');
    out.deployment = deployment;
  } else if (deployment) {
    throw new Error('a deployment file came, and agent.json names none');
  }
  return out;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [cmd, file, vaultDir, deployment] = process.argv.slice(2);
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (cmd === 'slack') {
      const r = slackConfig(raw);
      for (const n of r.notes) console.error(`note: ${n}`);
      process.stdout.write(`${JSON.stringify(r.config, null, 2)}\n`);
    } else if (cmd === 'agent') {
      process.stdout.write(`${JSON.stringify(agentFile(raw, vaultDir ?? '', deployment || ''), null, 2)}\n`);
    } else {
      throw new Error('takes slack <config.json> or agent <agent.json> <vault dir> [<deployment>]');
    }
  } catch (e) {
    console.error(`server-config: ${e.message}`);
    process.exit(1);
  }
}
