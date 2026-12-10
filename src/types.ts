/**
 * Pug compiler options the plugin accepts. Function-valued options are not: pass `filters` with the
 * `filtersModule` plugin option; `plugins` are not supported.
 */
export interface PugToHtmlPugOptions {
  /** Root for absolute `include` and `extends` paths. */
  basedir?: string;
  doctype?: string;
  /** Other names for filters, e.g. `{ md: 'markdown' }`. Aliases cannot point to other aliases. */
  filterAliases?: Record<string, string>;
  /** Default options of each filter, keyed by the name written in the template (the alias, if used). */
  filterOptions?: Record<string, Record<string, unknown>>;
  globals?: string[];
  /** Indent the html. Default: `false`. */
  pretty?: boolean | string;
  self?: boolean;
}

export interface PugToHtmlModule {
  /** Absolute path of an ESM or CommonJS module. */
  path: string;
  /** Named export to use. Default: the default export (`module.exports`). */
  exportName?: string;
}

/** An `input` entry with a base directory. */
export interface PugToHtmlInput {
  /** Directory the pages are found in; relative paths resolve from the current directory. */
  base: string;
  /** Globs relative to `base`. Default: every `.pug` file below `base`. */
  include?: string | string[];
  /** Globs relative to `base` that are not pages. */
  exclude?: string | string[];
  /**
   * Name of the html file, relative to `<dest>/<subfolder>`: `'flatten'` (default) gives
   * `<basename>.html`, `'preserve'` keeps the folders below `base`, a function gets the path of the
   * page relative to `base` (with `/` separators) and returns the html path.
   */
  output?: 'flatten' | 'preserve' | ((relPath: string) => string);
}

export interface PugToHtmlOptions {
  /**
   * Pages to compile, grouped by output subfolder: `{ [subfolder]: glob | glob[] | PugToHtmlInput }`
   * (fast-glob patterns). By default every page becomes `<dest>/<subfolder>/<basename>.html`.
   */
  input: Record<string, string | string[] | PugToHtmlInput>;
  /** Output directory. */
  dest: string;
  /** Locals passed to every template. Mutually exclusive with `templateParamsModule`. */
  templateParams?: Record<string, unknown>;
  /**
   * Absolute path of a module that exports the locals, or `{ path, exportName }`. Use it when the
   * locals hold functions: every worker thread imports the module itself.
   */
  templateParamsModule?: string | PugToHtmlModule;
  /**
   * Absolute path of a module that exports pug filters (`{ [name]: (text, options) => string }`), or
   * `{ path, exportName }`. Every worker thread imports the module itself.
   */
  filtersModule?: string | PugToHtmlModule;
  pugOptions?: PugToHtmlPugOptions;
  /** Worker threads used in a build: `'auto'` (default), a number, or `false` for the main thread. */
  workers?: 'auto' | number | false;
  /** Directory of the dev cache file `pug-cache.json`. Default: Vite's `cacheDir`. */
  cacheDir?: string;
  /**
   * Two pages that write the same html file: `'error'` throws, `'warn'` logs once and the last page wins.
   * Default: `'error'` in a build, `'warn'` in dev.
   */
  onCollision?: 'error' | 'warn';
  /**
   * Files `_*.pug` and anything under a `_*` folder are partials, not pages. Only the path below the
   * entry's `base` (or the static part of its glob) counts. Default: `true`.
   */
  ignoreUnderscore?: boolean;
  /**
   * Warn about `.pug` files that are not pages and that no page includes or extends. `true` scans the
   * roots of `input`; `{ roots }` scans these directories instead, e.g. one that also holds the layouts.
   * Default: `false`.
   */
  reportOrphans?: boolean | { roots: string[] };
}
