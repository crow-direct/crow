import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const AGENT_DIR = '/srv/crow/agent';
export const AGENTS_DIR = '/srv/crow/agents';
export const AGENT_LINK = `${AGENTS_DIR}/current`;
export const OWNER_DIR = `${AGENTS_DIR}/owner`;
export const APPROVE_BASE = 'https://approve.crow.direct';
export const RUNNER = Object.freeze(['sudo', '-n', '-u', 'crow-runner', '/usr/local/lib/crow/procure.sh']);
export const SELLER_TOOL_ENV = 'CROW_SELLER_TOOL_CREDENTIAL';
export const SELLER_TOOL_ITEM = 'runner-seller-tool';
export const OWNER_RUNNER = Object.freeze(['sudo', '-n', '-u', 'crow-runner', '/usr/local/lib/crow/owner.sh']);

export function slackConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('the Slack app config is not a JSON object');
  if (typeof raw.teamId !== 'string') throw new Error('the Slack app config has no teamId');
  const out = { ...raw, folder: AGENT_DIR, runner: [...RUNNER] };
  const notes = [];
  if (out.owner !== undefined && raw.owner?.server === 'passkey') {
    const owners = raw.owner.owners;
    if (!Array.isArray(owners) || owners.length === 0 || owners.some((o) => typeof o !== 'string' || !/^[UW][A-Z0-9]{2,20}$/.test(o))) throw new Error('owner.owners holds the vault owners\' Slack user IDs (U… or W…)');
    const wallets = raw.owner.wallets;
    if (wallets !== undefined && (!Array.isArray(wallets) || wallets.some((w) => !/^0x[0-9a-fA-F]{40}$/.test(String(w))))) throw new Error('owner.wallets lists the owners\' passkey wallet addresses (0x…)');
    out.owner = { dir: OWNER_DIR, owners: [...owners], command: [...OWNER_RUNNER], ...(wallets?.length ? { wallets: [...new Set(wallets.map((w) => w.toLowerCase()))] } : {}) };
    notes.push('Vault changes from Slack run on the server for a vault owned by a passkey: @Crow posts the approve.crow.direct link, and an owner approves on that page. owner.ts refuses them if the chain shows the vault owned by a key.');
  } else if (out.owner !== undefined) {
    delete out.owner;
    notes.push('Vault changes from Slack (show limits, set limits, add seller) stay off on the server: the vault is owned by a key, and the owner key never goes there. Make them on the Mac with tools/procure/owner.ts. For a vault owned by a passkey, set "server": "passkey" in the config\'s owner section.');
  }
  if (out.seller !== undefined && raw.seller?.api !== undefined) {
    const base = raw.seller.api?.base;
    let url;
    try { url = new URL(String(base)); } catch { url = undefined; }
    if (!url || url.protocol !== 'https:' || url.username || url.password) throw new Error('seller.api.base is the seller tool\'s https address, which the server can reach');
    const seller = { ...raw.seller };
    delete seller.command;
    out.seller = { ...seller, api: { base: String(base), credentialEnv: SELLER_TOOL_ENV, optional: true } };
    notes.push(`The seller half runs on the server against the seller tool at ${url.host}. Its credential comes from the 1Password item ${SELLER_TOOL_ITEM} (as ${SELLER_TOOL_ENV}); without that item the app starts and the seller half posts no buy request.`);
  } else if (out.seller !== undefined) {
    delete out.seller;
    notes.push('The seller half stays off on the server: its tool runs elsewhere. Give the config\'s seller section "api": {"base": "https://…", "credentialEnv": "…"} to run it on the server.');
  }
  return { config: out, notes };
}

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

export function ownerFile(raw, slack) {
  if (!raw || typeof raw !== 'object' || raw.version !== 1) throw new Error('agent.json is not a version 1 agent file');
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(raw.vault ?? ''))) throw new Error('agent.json names no vault');
  const wallets = slack?.owner?.wallets;
  if (wallets !== undefined && (!Array.isArray(wallets) || wallets.some((w) => !/^0x[0-9a-f]{40}$/.test(String(w))))) throw new Error('the Slack config\'s owner.wallets are not lowercase addresses');
  return { vault: raw.vault.toLowerCase(), agentLink: AGENT_LINK, decimals: 6, closeOldGrant: true, passkeyOnly: true, approve: { base: APPROVE_BASE, signed: false }, ...(wallets?.length ? { wallets: [...wallets] } : {}) };
}

const runDirectly = () => { try { return realpathSync(process.argv[1] ?? '') === fileURLToPath(import.meta.url); } catch { return false; } };

if (runDirectly()) {
  const [cmd, file, vaultDir, deployment] = process.argv.slice(2);
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (cmd === 'slack') {
      const r = slackConfig(raw);
      for (const n of r.notes) console.error(`note: ${n}`);
      process.stdout.write(`${JSON.stringify(r.config, null, 2)}\n`);
    } else if (cmd === 'owner') {
      process.stdout.write(`${JSON.stringify(ownerFile(raw, vaultDir ? JSON.parse(readFileSync(vaultDir, 'utf8')) : undefined), null, 2)}\n`);
    } else if (cmd === 'agent') {
      process.stdout.write(`${JSON.stringify(agentFile(raw, vaultDir ?? '', deployment || ''), null, 2)}\n`);
    } else {
      throw new Error('takes slack <config.json>, owner <agent.json> [<server Slack config>], or agent <agent.json> <vault dir> [<deployment>]');
    }
  } catch (e) {
    console.error(`server-config: ${e.message}`);
    process.exit(1);
  }
}
