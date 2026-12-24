import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const from = process.env.PLAYWRIGHT_CORE;
if (!from) throw new Error('set PLAYWRIGHT_CORE to a folder whose node_modules holds playwright-core');
const { chromium } = createRequire(join(from, 'node_modules/'))('playwright-core');
const URL_OF_PAGE = process.argv[2] ?? 'http://127.0.0.1:8963/og.html';
const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const FPS = 30, SOURCE = 180, LOOP = 360, STEP_MS = 1000 / FPS, STILL_Q = process.env.STILL_Q ?? '2';
const CLOCK = `(() => { let now = 0, id = 0; const q = [];
  window.requestAnimationFrame = (f) => { q.push([++id, f]); return id; };
  window.cancelAnimationFrame = (i) => { const k = q.findIndex((x) => x[0] === i); if (k >= 0) q.splice(k, 1); };
  performance.now = () => now;
  window.__tick = (dt) => { now += dt; for (const [, f] of q.splice(0)) f(now); return q.length; };
})();`;

const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'ignore', 'inherit'] });
  if (r.status !== 0) throw new Error(`${cmd} failed`);
};
const open = async (browser, scale) => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: scale });
  await page.addInitScript(CLOCK);
  await page.goto(URL_OF_PAGE, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await page.addScriptTag({ url: new URL('home-crow.js', URL_OF_PAGE).href });
  await page.waitForSelector('.ghost.alive', { timeout: 30_000 });
  await page.waitForTimeout(400);
  return page;
};

const dir = mkdtempSync(join(tmpdir(), 'crow-og-'));
const browser = await chromium.launch({ executablePath: CHROME, args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  const still = await open(browser, 2);
  await still.screenshot({ path: join(dir, 'still.png') });
  await still.close();
  run('ffmpeg', ['-y', '-loglevel', 'error', '-i', join(dir, 'still.png'), '-pix_fmt', 'yuvj444p', '-q:v', STILL_Q, here('og.jpg')]);

  const page = await open(browser, 4 / 3);
  for (let i = 0; i < SOURCE; i++) {
    const waiting = await page.evaluate(([dt, u]) => { document.documentElement.style.setProperty('--u', u); return window.__tick(dt); }, [STEP_MS, i / (SOURCE - 1)]);
    if (i === 0 && waiting === 0) throw new Error('the crow is not moving: home-crow.js asked for no frame');
    await page.screenshot({ path: join(dir, `s${String(i).padStart(4, '0')}.png`) });
  }
  const list = Array.from({ length: LOOP }, (_, k) => `file '${join(dir, `s${String(Math.round((SOURCE - 1) * (1 - Math.cos((2 * Math.PI * k) / LOOP)) / 2)).padStart(4, '0')}.png`)}'\nduration ${(1 / FPS).toFixed(6)}`).join('\n');
  writeFileSync(join(dir, 'loop.txt'), `${list}\n`);
  run('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(dir, 'loop.txt'), '-vf', `fps=${FPS},format=yuv420p`, '-c:v', 'libx264', '-preset', 'slow', '-crf', '23', '-movflags', '+faststart', '-an', here('og.mp4')]);
  console.log('wrote site/og.jpg and site/og.mp4');
} finally {
  await browser.close();
  rmSync(dir, { recursive: true, force: true });
}
