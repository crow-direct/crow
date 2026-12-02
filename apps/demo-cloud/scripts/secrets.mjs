import { spawn } from 'node:child_process';

const NAMES = ['HOLDBACK_ANTHROPIC_API_KEY', 'HOLDBACK_OPENAI_COMPATIBLE_API_KEY', 'HOLDBACK_OPENAI_COMPATIBLE_BASE_URL', 'HOLDBACK_GOOGLE_API_KEY'];
const WORKER = 'holdback-op1';

const missing = NAMES.filter((n) => !process.env[n]);
if (missing.length) {
  console.error(`refusing: ${missing.join(', ')} not set. Run it under op run --env-file=config/secrets/judges.refs (values are never printed).`);
  process.exit(2);
}
if (!process.env.HOLDBACK_OPENAI_COMPATIBLE_BASE_URL.startsWith('https://')) {
  console.error('refusing: HOLDBACK_OPENAI_COMPATIBLE_BASE_URL is not an https URL.');
  process.exit(2);
}

const child = spawn('pnpm', ['exec', 'wrangler', 'secret', 'bulk', '--name', WORKER], { cwd: new URL('../../../', import.meta.url), stdio: ['pipe', 'inherit', 'inherit'] });
child.stdin.end(JSON.stringify(Object.fromEntries(NAMES.map((n) => [n, process.env[n]]))));
child.on('exit', (code) => {
  console.log(code === 0 ? `Set ${NAMES.join(', ')} on ${WORKER}.` : `wrangler secret bulk exited with ${code}`);
  process.exit(code ?? 1);
});
