import { describe, expect, it } from 'vitest';
// @ts-expect-error -- a plain ESM script without type declarations
import { plan } from '../scripts/deploy-plan.mjs';

const FROM = 'a'.repeat(40);
const names = (changed: string[], o: object = {}) => {
  const r = plan({ changed, from: FROM, superseded: false, onSwitch: 'on', ...o });
  return { surfaces: r.surfaces.map((s: { name: string }) => s.name), deploy: r.deploy, why: r.why };
};

describe('the automatic deploy plan (crow#1094)', () => {
  it('deploys the operators, then the test agents, then the site, whatever order the files changed in', () => {
    expect(names(['site/llms.txt', 'apps/test-agents/src/seller.ts', 'apps/operator/src/app.ts']).surfaces).toEqual(['operators', 'test-agents', 'site']);
    expect(names([], { from: '' }).surfaces).toEqual(['operators', 'test-agents', 'site']);
  });

  it.each([
    [['formal/Holdback.tla', 'apps/demo-cloud/notes.md', '.github/workflows/ci.yml', 'apps/operator/src/app.test.ts', 'contracts/src/Rules.sol', 'apps/slack-app/src/app.ts'], []],
    [['apps/adjudicator/src/kept-policies.json'], ['operators']],
    [['apps/demo-cloud/src/worker.ts'], ['operators', 'test-agents']],
    [['apps/test-agents/src/buyer.ts', 'scripts/deploy-worker.mjs', 'apps/test-ramp/src/worker.ts', 'apps/early-access/src/index.ts'], ['test-agents']],
    [['scripts/deploy-lib.mjs'], ['operators', 'test-agents', 'site']],
    [['apps/own-seller/src/entry.ts', 'contracts/deployments/sepolia.json'], ['site']],
    [['packages/core/src/index.ts'], ['operators', 'test-agents', 'site']],
    [['pnpm-lock.yaml'], ['operators', 'test-agents', 'site']],
  ])('maps the changed files %j to %j', (changed, surfaces) => {
    expect(names(changed).surfaces).toEqual(surfaces);
  });

  it.each([
    ['on', false, true, null],
    ['', false, false, 'paused: the repository variable CROW_AUTO_DEPLOY reads "", not "on"'],
    ['off', false, false, 'paused: the repository variable CROW_AUTO_DEPLOY reads "off", not "on"'],
    ['dry-run', false, false, 'this is a dry run'],
    ['on', true, false, 'a newer commit is on main or already deployed, and its own run deploys it'],
  ])('with the switch at %j and superseded %s, deploys %s', (onSwitch, superseded, deploy, why) => {
    expect(names(['site/llms.txt'], { onSwitch, superseded })).toEqual({ surfaces: ['site'], deploy, why });
  });
});
