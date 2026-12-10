// Finds the pages of one `input` entry and names their html files.
//
// An entry is a glob, an array of globs (`!pattern` excludes), or `{ base, include, exclude, output }`
// with globs relative to `base`.
import { createRequire } from 'module';
import path from 'path';
import type { PugToHtmlInput } from './types.js';

const require = createRequire(import.meta.url);
const fg = require('fast-glob') as typeof import('fast-glob');

export type InputEntry = string | string[] | PugToHtmlInput;

export interface FoundPage {
  filePath: string;
  /** Path of the html file relative to `<dest>/<subfolder>`. */
  relOutput: string;
}

const toArray = (value: string | string[] | undefined): string[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

const isGlobList = (value: unknown): value is string | string[] =>
  typeof value === 'string' || (Array.isArray(value) && value.every((item) => typeof item === 'string'));

const isObjectEntry = (entry: InputEntry): entry is PugToHtmlInput => !isGlobList(entry);

export function validateInputEntry(name: string, entry: unknown): void {
  const invalid = () =>
    new Error(`pug-to-html: "input.${name}" must be a glob, an array of globs or { base, include, exclude, output }`);
  if (isGlobList(entry)) return;
  if (!entry || typeof entry !== 'object') throw invalid();

  const { base, include, exclude, output } = entry as Partial<PugToHtmlInput>;
  if (typeof base !== 'string' || base === '') throw invalid();
  for (const [option, globs] of [
    ['include', include],
    ['exclude', exclude],
  ] as const) {
    if (globs === undefined) continue;
    if (!isGlobList(globs)) throw invalid();
    const absolute = toArray(globs).find((glob) => path.isAbsolute(glob));
    if (absolute !== undefined) {
      throw new Error(`pug-to-html: "input.${name}.${option}" must be relative to "base", got ${absolute}`);
    }
  }
  if (output !== undefined && output !== 'flatten' && output !== 'preserve' && typeof output !== 'function') {
    throw invalid();
  }
}

const htmlName = (file: string) => `${path.basename(file, '.pug')}.html`;

export function findPages(entry: InputEntry): FoundPage[] {
  if (!isObjectEntry(entry)) {
    return fg.globSync(entry).map((filePath) => ({ filePath, relOutput: htmlName(filePath) }));
  }

  const base = path.resolve(entry.base);
  const files = fg
    .globSync(toArray(entry.include ?? '**/*.pug'), { cwd: base, ignore: toArray(entry.exclude), absolute: true })
    .sort();
  const output = entry.output ?? 'flatten';

  return files.map((filePath) => {
    const relPath = path.relative(base, filePath).split(path.sep).join('/');
    let relOutput: string;
    if (output === 'flatten') relOutput = htmlName(filePath);
    else if (output === 'preserve') relOutput = relPath.replace(/\.pug$/, '.html');
    else relOutput = output(relPath);
    return { filePath, relOutput };
  });
}
