// Vite plugin: compiles standalone pug pages to html files in `dest`.
//
// Options:
// - `input`: `{ [subfolder]: glob | glob[] | { base, include, exclude, output } }`. By default every
//   matched file becomes `<dest>/<subfolder>/<name>.html`; `output: 'preserve'` keeps the folders below
//   `base`.
// - `dest`: output directory.
// - `templateParams`: object passed to every template.
// - `templateParamsModule`: absolute path of a module that exports the params, or
//   `{ path, exportName }`. Use it instead of `templateParams` when the params hold functions:
//   functions cannot be sent to worker threads, so each worker imports the module itself.
// - `filtersModule`: absolute path of a module that exports pug filters, or `{ path, exportName }`.
//   Every worker imports it itself.
// - `pugOptions`: `basedir`, `doctype`, `filterAliases`, `filterOptions`, `globals`, `pretty`
//   (default `false`), `self`.
// - `workers`: `'auto'` (default), a number of worker threads, or `false` to compile on the main
//   thread.
// - `cacheDir`: directory of the dev cache. Default: Vite's `cacheDir`.
// - `ignoreUnderscore`: files `_*.pug` and folders `_*/` are not pages. Default: `true`.
// - `reportOrphans`: `true` or `{ roots }`: warn about pug files that are not pages and that no page
//   includes or extends.
// - `onCollision`: `'error'` or `'warn'` when two pages write the same html file. Default: `'error'`
//   in a build, `'warn'` in dev.
//
// Build: pages are compiled in worker threads from `buildStart`, while the bundler works, and are
// written in `closeBundle`. They cannot be written earlier: `vite:prepare-out-dir` empties
// `outDir` in `renderStart`, after `buildStart`.
// Dev: pages are compiled on the main thread, and only when a page or its includes changed.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import type { Plugin, ResolvedConfig, ViteDevServer } from 'vite';
import { createCompiler, loadModuleSpec, validatePugOptions } from './compiler.js';
import type { ModuleSpec, RenderResult } from './compiler.js';
import { findOrphans } from './orphans.js';
import { entryRoots, findPages, validateInputEntry } from './pages.js';
import { CompileCancelledError, compileInWorkers } from './pool.js';
import type { PugToHtmlModule, PugToHtmlOptions } from './types.js';

export type { PugToHtmlInput, PugToHtmlModule, PugToHtmlOptions, PugToHtmlPugOptions } from './types.js';

const require = createRequire(import.meta.url);
const pc = require('picocolors') as typeof import('picocolors');

// Used until `configResolved` provides Vite's logger, e.g. when the hooks are called directly.
interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, options?: { error?: Error }): void;
}

const consoleLogger: Logger = {
  info: (message) => console.log(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};

interface CacheEntry {
  output: string;
  dependencies: string[];
  mtimes: Record<string, number | null>;
}

interface PugCache {
  version: number;
  files: Record<string, CacheEntry>;
}

interface Page {
  filePath: string;
  htmlPath: string;
}

interface BuildJob {
  pages: Page[];
  workerCount: number;
  startedAt: number;
  promise: Promise<RenderResult[]> | null;
  cancel: () => void;
  compiledAt?: number | null;
}

const PUG_CACHE_VERSION = 1;
const PUG_CACHE_FILE = 'pug-cache.json';
// Measured on 305 pages: 4 workers are 2.5x faster than the main thread, more are not faster.
// Every worker parses the shared includes itself, so extra workers mostly repeat that work.
const MAX_AUTO_WORKERS = 4;
// A worker costs about 100 ms to start; do not start one for a handful of pages.
const MIN_PAGES_PER_WORKER = 8;

const isCloneable = (value: unknown): boolean => {
  try {
    structuredClone(value);
    return true;
  } catch {
    return false;
  }
};

const resolveTemplateParamsSpec = (
  templateParams: PugToHtmlOptions['templateParams'],
  templateParamsModule: PugToHtmlOptions['templateParamsModule'],
): ModuleSpec => {
  if (templateParamsModule === undefined) {
    if (templateParams !== undefined && (templateParams === null || typeof templateParams !== 'object')) {
      throw new Error(`pug-to-html: "templateParams" must be an object, got ${typeof templateParams}`);
    }
    return { value: templateParams ?? {} };
  }
  if (templateParams !== undefined) {
    throw new Error('pug-to-html: pass either "templateParams" or "templateParamsModule", not both');
  }

  return resolveModuleOption('templateParamsModule', templateParamsModule);
};

// `filtersModule`: filters are functions, so they always come from a module the workers import.
const resolveFiltersSpec = (filtersModule: PugToHtmlOptions['filtersModule']): ModuleSpec =>
  filtersModule === undefined ? { value: {} } : resolveModuleOption('filtersModule', filtersModule);

const resolveModuleOption = (name: string, option: string | PugToHtmlModule): ModuleSpec => {
  const spec: Partial<PugToHtmlModule> | null = typeof option === 'string' ? { path: option } : option;
  if (!spec || typeof spec.path !== 'string' || !path.isAbsolute(spec.path)) {
    throw new Error(`pug-to-html: "${name}" must be an absolute path or { path, exportName }`);
  }
  return { path: spec.path, exportName: spec.exportName };
};

export default function pugToHtmlPlugin(options: PugToHtmlOptions): Plugin {
  const {
    input,
    dest,
    templateParams,
    templateParamsModule,
    filtersModule,
    pugOptions = {},
    workers = 'auto',
    cacheDir,
    onCollision,
    ignoreUnderscore = true,
    reportOrphans = false,
  } = options ?? {};
  if (!input || typeof input !== 'object') {
    throw new Error(`pug-to-html: "input" must be an object, got ${typeof input}`);
  }
  Object.entries(input).forEach(([subfolder, entry]) => validateInputEntry(subfolder, entry));
  if (!dest) {
    throw new Error('pug-to-html: "dest" is required');
  }
  if (workers !== 'auto' && workers !== false && !(Number.isInteger(workers) && workers >= 0)) {
    throw new Error(`pug-to-html: "workers" must be 'auto', false or a non-negative integer, got ${workers}`);
  }
  if (onCollision !== undefined && onCollision !== 'error' && onCollision !== 'warn') {
    throw new Error(`pug-to-html: "onCollision" must be 'error' or 'warn', got ${String(onCollision)}`);
  }
  const isRootList = (value: unknown) => Array.isArray(value) && value.every((root) => typeof root === 'string');
  if (typeof reportOrphans !== 'boolean' && !(reportOrphans && isRootList(reportOrphans.roots))) {
    throw new Error('pug-to-html: "reportOrphans" must be a boolean or { roots: string[] }');
  }
  validatePugOptions(pugOptions);
  const templateParamsSpec = resolveTemplateParamsSpec(templateParams, templateParamsModule);
  const filtersSpec = resolveFiltersSpec(filtersModule);
  const canUseWorkers = templateParamsSpec.path !== undefined || isCloneable(templateParamsSpec.value);

  const destRoot = path.resolve(dest);
  const globResults: Record<string, string[]> = {};
  const writtenFiles: string[] = [];
  // html paths written by two pages at the last collect, already reported: warn once, not on every
  // dev recompile. A collision that goes away and comes back is reported again.
  const reportedCollisions = new Set<string>();
  let isBuild = false;
  let viteCacheDir: string | undefined;
  let logger: Logger = consoleLogger;
  let buildJob: BuildJob | null = null;
  let compilerPromise: Promise<ReturnType<typeof createCompiler>> | undefined;

  const getCachePath = () =>
    path.resolve(cacheDir ?? viteCacheDir ?? path.resolve('node_modules/.vite'), PUG_CACHE_FILE);

  const getCompiler = () => {
    compilerPromise ??= Promise.all([loadModuleSpec(templateParamsSpec), loadModuleSpec(filtersSpec)]).then(
      ([params, filters]) => createCompiler({ templateParams: params, filters, pugOptions }),
    );
    return compilerPromise;
  };

  const formatSize = (bytes: number) => {
    const kb = bytes / 1024;
    if (kb >= 1024) {
      return `${(kb / 1024).toFixed(2)} MB`;
    }
    if (kb >= 1) {
      return `${kb.toFixed(2)} kB`;
    }
    return `${bytes} B`;
  };

  const colorBySize = (str: string, bytes: number) => {
    if (bytes < 10240) return pc.green(str);
    if (bytes < 102400) return pc.yellow(str);
    return pc.red(str);
  };

  const logBuildOutput = (summary: string) => {
    if (writtenFiles.length === 0) return;

    const maxLen = Math.max(...writtenFiles.map((f) => path.basename(f).length));
    const pad = maxLen + 4;

    logger.info('');
    writtenFiles.forEach((outPath) => {
      if (!existsSync(outPath)) return;
      const { size } = statSync(outPath);
      const sizeStr = formatSize(size);
      const dir = pc.dim(`${path.dirname(outPath)}/`);
      const name = path.basename(outPath);
      logger.info(
        `${dir}${colorBySize(name, size)}${' '.repeat(pad - name.length)}${pc.bold(colorBySize(sizeStr, size))}`,
      );
    });
    logger.info(`  ${pc.dim(`${writtenFiles.length} files, ${summary}`)}`);
  };

  const loadCache = (): PugCache => {
    const cachePath = getCachePath();
    if (!existsSync(cachePath)) {
      return { version: PUG_CACHE_VERSION, files: {} };
    }

    try {
      const cache = JSON.parse(readFileSync(cachePath, 'utf8')) as PugCache;
      if (cache.version !== PUG_CACHE_VERSION || !cache.files) {
        return { version: PUG_CACHE_VERSION, files: {} };
      }
      return cache;
    } catch {
      return { version: PUG_CACHE_VERSION, files: {} };
    }
  };

  const getMtimeMs = (file: string): number | null => (existsSync(file) ? statSync(file).mtimeMs : null);

  const isCacheFresh = (htmlPath: string, cacheEntry: CacheEntry | undefined): boolean => {
    if (!cacheEntry || cacheEntry.output !== htmlPath || !existsSync(htmlPath)) {
      return false;
    }

    const dependencies = cacheEntry.dependencies ?? [];
    if (dependencies.length === 0) {
      return false;
    }

    return dependencies.every((dependency) => {
      const mtimeMs = getMtimeMs(dependency);
      return mtimeMs !== null && mtimeMs === cacheEntry.mtimes[dependency];
    });
  };

  const writeCache = (cache: PugCache) => {
    const cachePath = getCachePath();
    mkdirSync(path.dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, `${JSON.stringify(cache, null, 2)}\n`);
  };

  const collectPages = (): Page[] => {
    const pages: Page[] = [];
    const owners = new Map<string, string>();
    const collisions = new Set<string>();

    Object.entries(input).forEach(([subfolder, entry]) => {
      const found = findPages(entry, { ignoreUnderscore });
      globResults[subfolder] = found.map((page) => page.filePath);
      const subfolderDir = path.resolve(destRoot, subfolder);

      found.forEach(({ filePath, relOutput }) => {
        if (typeof relOutput !== 'string' || relOutput === '') {
          throw new Error(`pug-to-html: the output path of ${filePath} is empty`);
        }
        if (path.isAbsolute(relOutput)) {
          throw new Error(`pug-to-html: the output path of ${filePath} must be relative, got ${relOutput}`);
        }
        const htmlPath = path.resolve(subfolderDir, relOutput);
        if (!htmlPath.startsWith(destRoot + path.sep)) {
          throw new Error(`pug-to-html: output of ${filePath} is outside "dest": ${htmlPath}`);
        }
        if (!htmlPath.startsWith(subfolderDir + path.sep)) {
          throw new Error(`pug-to-html: output of ${filePath} is outside ${subfolderDir}: ${htmlPath}`);
        }
        const owner = owners.get(htmlPath);
        if (owner !== undefined && owner !== filePath) {
          if ((onCollision ?? (isBuild ? 'error' : 'warn')) === 'error') {
            throw new Error(`pug-to-html: ${owner} and ${filePath} both write ${htmlPath}`);
          }
          collisions.add(htmlPath);
          if (!reportedCollisions.has(htmlPath)) {
            logger.warn(pc.yellow(`pug-to-html: ${owner} and ${filePath} both write ${htmlPath}; the last one wins`));
          }
        }
        owners.set(htmlPath, filePath);
        pages.push({ filePath, htmlPath });
      });
    });

    reportedCollisions.clear();
    collisions.forEach((htmlPath) => reportedCollisions.add(htmlPath));
    return pages;
  };

  const writePage = ({ filePath, htmlPath }: Page, { html, dependencies }: RenderResult, cache: PugCache) => {
    mkdirSync(path.dirname(htmlPath), { recursive: true });
    writeFileSync(htmlPath, html);
    writtenFiles.push(htmlPath);

    const allDependencies = [...new Set([filePath, ...dependencies])];
    const mtimes: Record<string, number | null> = {};
    allDependencies.forEach((dependency) => {
      mtimes[dependency] = getMtimeMs(dependency);
    });

    cache.files[filePath] = { output: htmlPath, dependencies: allDependencies, mtimes };
  };

  // Removes the html of pages that are in the cache but no longer matched by `input`. Only paths
  // recorded in the cache are removed, and only inside this plugin's output folders: another plugin
  // instance can share the cache file. When a current page writes the same html file, its html is
  // now missing, so `compileStale` writes it again instead of keeping the removed page's content.
  // A page whose html path changed (e.g. `output: 'flatten'` → `'preserve'`) has its old html removed
  // the same way, unless a current page writes that path. Returns whether the cache changed.
  const removeGonePages = (pages: Page[], cache: PugCache): boolean => {
    const pageFiles = new Set(pages.map((page) => page.filePath));
    const outputDirs = Object.keys(input).map((subfolder) => path.resolve(destRoot, subfolder) + path.sep);
    const isOwnOutput = (output: unknown): boolean =>
      typeof output === 'string' && outputDirs.some((dir) => output.startsWith(dir));
    const gone = Object.keys(cache.files).filter(
      (filePath) => !pageFiles.has(filePath) && isOwnOutput(cache.files[filePath]?.output),
    );

    const currentOutputs = new Set(pages.map((page) => page.htmlPath));
    const moved = pages
      .map((page) => page.filePath)
      .filter((filePath) => {
        const output = cache.files[filePath]?.output;
        return isOwnOutput(output) && !currentOutputs.has(output as string);
      });

    [...gone, ...moved].forEach((filePath) => {
      const output = cache.files[filePath]?.output;
      if (output) rmSync(output, { force: true });
      delete cache.files[filePath];
    });
    return gone.length + moved.length > 0;
  };

  const inputRoots = () => [...new Set(Object.values(input).flatMap((entry) => entryRoots(entry)))];

  const orphanRoots = (): string[] => {
    if (reportOrphans === false) return [];
    if (reportOrphans === true) return inputRoots();
    return reportOrphans.roots.map((root) => path.resolve(root));
  };

  // The last dev report, so an unchanged list is not repeated on every recompile.
  let lastOrphanReport = '';

  // `used`: the pages of every entry and the files they include or extend.
  const logOrphans = (used: Iterable<string>) => {
    if (reportOrphans === false) return;
    const orphans = findOrphans(orphanRoots(), new Set([...used].map((file) => path.resolve(file))));
    const report = orphans.join('\n');
    if (report === lastOrphanReport) return;
    lastOrphanReport = report;
    if (orphans.length === 0) return;
    const list = orphans.map((file) => `  ${path.relative(process.cwd(), file)}`).join('\n');
    logger.warn(pc.yellow(`pug-to-html: ${orphans.length} pug files are not pages and no page uses them:\n${list}`));
  };

  // Dev: compile on the main thread the pages whose html is missing or older than its sources.
  const compileStale = async () => {
    const compiler = await getCompiler();
    const cache = loadCache();
    writtenFiles.length = 0;
    let cacheChanged = false;

    try {
      const pages = collectPages();
      cacheChanged = removeGonePages(pages, cache);
      pages.forEach((page) => {
        if (isCacheFresh(page.htmlPath, cache.files[page.filePath])) return;
        writePage(page, compiler.render(page.filePath), cache);
      });
      logOrphans(pages.flatMap((page) => [page.filePath, ...(cache.files[page.filePath]?.dependencies ?? [])]));
    } finally {
      if (cacheChanged || writtenFiles.length > 0) writeCache(cache);
    }
  };

  const resolveWorkerCount = (pageCount: number): number => {
    if (workers === false || !canUseWorkers) return 0;
    const limit = workers === 'auto' ? Math.min(os.availableParallelism(), MAX_AUTO_WORKERS) : workers;
    return Math.min(limit, Math.floor(pageCount / MIN_PAGES_PER_WORKER));
  };

  // Build: every page is compiled, the dev cache is not consulted. `outDir` is emptied during the
  // build, and a production build must not depend on file mtimes.
  const startBuildJob = (): BuildJob => {
    const startedAt = performance.now();
    const pages = collectPages();
    const workerCount = resolveWorkerCount(pages.length);

    if (workerCount === 0) {
      // Compiled in `closeBundle`: compiling here would block the bundler's JS hooks.
      return { pages, workerCount, startedAt, promise: null, cancel: () => {} };
    }

    const { promise, cancel } = compileInWorkers({
      files: pages.map((page) => page.filePath),
      workerCount,
      workerData: { templateParams: templateParamsSpec, filters: filtersSpec, pugOptions },
    });
    const job: BuildJob = { pages, workerCount, startedAt, promise, cancel, compiledAt: null };
    promise.then(
      () => {
        job.compiledAt = performance.now();
      },
      // The rejection is reported from `closeBundle`; do not let it become an unhandled rejection.
      () => {},
    );

    return job;
  };

  const finishBuildJob = async (job: BuildJob) => {
    const waitStartedAt = performance.now();
    let results: RenderResult[];
    if (job.promise) {
      results = await job.promise;
    } else {
      const compiler = await getCompiler();
      results = job.pages.map((page) => compiler.render(page.filePath));
    }

    const cache = loadCache();
    writtenFiles.length = 0;
    job.pages.forEach((page, index) => writePage(page, results[index] as RenderResult, cache));
    // Lets the next dev start skip the pages this build has just written.
    if (writtenFiles.length > 0) writeCache(cache);
    lastOrphanReport = '';
    logOrphans(job.pages.flatMap((page, index) => [page.filePath, ...(results[index]?.dependencies ?? [])]));

    const seconds = (from: number, to = performance.now()) => `${((to - from) / 1000).toFixed(2)}s`;
    logBuildOutput(
      job.promise
        ? `${seconds(job.startedAt, job.compiledAt ?? undefined)} in ${job.workerCount} workers, ${seconds(waitStartedAt)} after the bundle`
        : seconds(waitStartedAt),
    );
  };

  const collectWatchedDirs = () => {
    // The roots, watched recursively: a folder created under them later is seen too.
    const dirs = new Set<string>([...inputRoots(), ...orphanRoots()]);

    Object.values(globResults).forEach((files) => {
      files.forEach((f) => dirs.add(path.dirname(f)));
    });

    const cache = loadCache();
    Object.values(cache.files).forEach((entry) => {
      (entry.dependencies ?? []).forEach((dep) => {
        dirs.add(path.dirname(dep));
      });
    });

    return dirs;
  };

  const refreshOnPugChange = async (server: ViteDevServer, file: string) => {
    if (!file.endsWith('.pug')) return;
    try {
      await compileStale();
      server.ws.send({ type: 'full-reload' });
    } catch (cause) {
      // A broken template must not take the dev server down: report it and wait for the fix.
      const error = cause instanceof Error ? cause : new Error(String(cause));
      server.config.logger.error(pc.red(error.message), { error });
      server.ws.send({ type: 'error', err: { message: error.message, stack: error.stack ?? '' } });
    }
  };

  return {
    name: 'pug-to-html',
    configResolved(config: ResolvedConfig) {
      isBuild = config.command === 'build';
      viteCacheDir = config.cacheDir;
      logger = config.logger ?? consoleLogger;
    },
    buildStart() {
      if (!isBuild) return;
      // `vite build --watch` starts a new build while the previous one may still be compiling.
      buildJob?.cancel();
      buildJob = startBuildJob();
    },
    buildEnd(error?: Error) {
      if (error) buildJob?.cancel();
    },
    async closeBundle() {
      if (!isBuild) return;
      const job = buildJob ?? startBuildJob();
      buildJob = null;

      try {
        await finishBuildJob(job);
      } catch (error) {
        // Cancelled because the bundle failed: that error is the one to report.
        if (!(error instanceof CompileCancelledError)) throw error;
      }
    },
    async configureServer(server: ViteDevServer) {
      await compileStale();

      collectWatchedDirs().forEach((dir) => server.watcher.add(dir));

      server.watcher.on('add', (file: string) => refreshOnPugChange(server, file));
      server.watcher.on('change', (file: string) => refreshOnPugChange(server, file));
      server.watcher.on('unlink', (file: string) => refreshOnPugChange(server, file));
    },
  };
}
