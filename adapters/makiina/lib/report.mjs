import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function writeReport(out, runs) {
  const local = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
  const evidence = runs.map((run) => {
    const load = (name) => readFileSync(join(out, run.name, name + '.json'), 'utf8');
    return {
      ...run,
      file: load(run.openedByBuyer ? 'delivery' : 'withheld'),
      terms: load('terms'),
      result: load('result'),
    };
  });
  const page = local('./report.html')
    .replace('/*BRAND*/', () => local('../../../site/brand/tokens.css'))
    .replaceAll('<!--WORD-->', () => local('../../../site/crow-word.svg'))
    .replace('/*MONEY*/', () => local('./money.mjs').replace('export function', 'function'))
    .replace('/*FILM*/', () => local('./film.js'))
    .replace('<!--RUN_DATA-->', () => JSON.stringify(evidence).replaceAll('<', '\\u003c'));
  writeFileSync(join(out, 'index.html'), page, { flag: 'wx' });
}
