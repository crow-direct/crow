import { spawnSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SWITCH = 'CROW_AUTO_DEPLOY';
export const SURFACES = [
  { name: 'operators', command: 'pnpm demo-cloud:deploy', paths: ['apps/demo-cloud/', 'apps/operator/', 'apps/adjudicator/'] },
  { name: 'test-agents', command: 'node scripts/deploy-worker.mjs --app test-agents', paths: ['apps/test-agents/', 'apps/demo-cloud/', 'apps/site/build-info.js', 'scripts/deploy-worker.mjs'] },
  { name: 'site', command: 'pnpm site:deploy', paths: ['site/', 'apps/site/', 'apps/own-seller/', 'apps/test-ramp/src/vault-buy.mjs.txt', 'apps/operator/src/problems.ts', 'apps/demo-cloud/src/telemetry.ts', 'contracts/deployments/'] },
];
const NEVER_BUILT = /\.md$|\.(test|spec)\.[cm]?[jt]sx?$/;
const NOT_DEPLOYED = /^(docs|formal|ci|tests|reports|\.github|\.claude|contracts|apps\/[^/]+)\//;

export function surfacesFor(file) {
  if (NEVER_BUILT.test(file)) return [];
  const owners = SURFACES.filter((s) => s.paths.some((p) => file.startsWith(p)));
  return owners.length || NOT_DEPLOYED.test(file) ? owners : SURFACES;
}

export function plan({ changed, from, superseded, onSwitch }) {
  const surfaces = from ? SURFACES.filter((s) => changed.some((f) => surfacesFor(f).includes(s))) : SURFACES;
  const why = superseded ? 'a newer commit is on main or already deployed, and its own run deploys it'
    : surfaces.length === 0 ? 'no changed file reaches a deployed surface'
    : onSwitch === 'dry-run' ? 'this is a dry run'
    : onSwitch !== 'on' ? `paused: the repository variable ${SWITCH} reads ${JSON.stringify(onSwitch ?? '')}, not "on"`
    : null;
  return { surfaces, deploy: why === null, why };
}

const SHA = /^[0-9a-f]{40}$/;
const git = (...args) => spawnSync('git', args, { encoding: 'utf8' });
const refuse = (why) => {
  console.error(`Refused: ${why}`);
  process.exit(2);
};

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { DEPLOY_TO: to = '', DEPLOY_FROM: from = '', DEPLOY_MAIN: main = '', DEPLOY_SWITCH: onSwitch = '' } = process.env;
  for (const [name, v] of [['DEPLOY_TO', to], ['DEPLOY_FROM', from], ['DEPLOY_MAIN', main]]) {
    if ((name === 'DEPLOY_TO' || v) && !SHA.test(v)) refuse(`${name} must be a full 40-character commit, and it reads ${JSON.stringify(v.slice(0, 80))}`);
  }
  const ancestor = from ? git('merge-base', '--is-ancestor', from, to).status : 0;
  if (ancestor > 1) refuse(`git cannot compare ${from.slice(0, 7)} with ${to.slice(0, 7)}; fetch the full history`);
  const diff = from ? git('diff', '--name-only', from, to) : { status: 0, stdout: '' };
  if (diff.status !== 0) refuse(`git diff ${from.slice(0, 7)} ${to.slice(0, 7)} failed`);
  const r = plan({ changed: diff.stdout.split('\n').filter(Boolean), from, superseded: (main && main !== to) || ancestor === 1, onSwitch });
  console.log(`Deploy plan for commit ${to.slice(0, 7)}, ${from ? `against the last deployed commit ${from.slice(0, 7)}` : 'with no earlier automatic deploy on record, so every surface'}: ${r.surfaces.map((s) => s.name).join(', ') || 'no surface'}.`);
  r.surfaces.forEach((s, i) => console.log(`  ${i + 1}. ${s.name}: ${s.command}`));
  console.log(r.deploy ? 'Deploying in this order.' : `Deploying nothing: ${r.why}.`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `deploy=${r.deploy}\n${SURFACES.map((s) => `${s.name}=${r.deploy && r.surfaces.includes(s)}`).join('\n')}\n`);
}
