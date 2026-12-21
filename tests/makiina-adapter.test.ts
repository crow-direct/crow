import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { it } from 'vitest';

const cwd = fileURLToPath(new URL('../adapters/makiina/', import.meta.url));

it('checks simulated actuator samples and refuses hardware without the kit', () => {
  execFileSync('python3', ['-m', 'unittest', 'discover', '-s', 'tests'], { cwd });
});

it('replays both actuator contracts on SimChain without the kit', () => {
  execFileSync(process.execPath, ['--test', 'tests/adapter.test.mjs'], { cwd, timeout: 90_000 });
}, 100_000);
