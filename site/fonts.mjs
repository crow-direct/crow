import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FACES = [
  ['ABCAreal-Regular.woff2', 400],
  ['ABCAreal-Medium.woff2', 500],
];
export const SHEETS = ['home.css', 'pages.css', 'design.css'];

export const fontFaceCss = () => FACES.map(([file, weight]) => `@font-face { font-family: "ABC Areal"; src: url("/fonts/${file}") format("woff2"); font-weight: ${weight}; font-style: normal; font-display: swap; }\n`).join('');

export function fontsDir(env = process.env) {
  if (env.CROW_FONTS_DIR) return env.CROW_FONTS_DIR;
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dirname(fileURLToPath(import.meta.url)), encoding: 'utf8' }).trim();
  return join(dirname(common), 'reports/crow-private/brand/fonts/areal');
}

export function addFonts(out, dir = fontsDir()) {
  const missing = FACES.map(([file]) => file).filter((file) => !existsSync(join(dir, file)));
  if (missing.length > 0) return `ABC Areal is NOT in this build, so pages show Arial: ${dir} has no ${missing.join(' and no ')} (docs/operations.md, "The site's typeface")`;
  mkdirSync(join(out, 'fonts'), { recursive: true });
  for (const [file] of FACES) copyFileSync(join(dir, file), join(out, 'fonts', file));
  for (const sheet of SHEETS) writeFileSync(join(out, sheet), fontFaceCss() + readFileSync(join(out, sheet), 'utf8'));
  return `ABC Areal is in this build: ${FACES.length} font files`;
}
