// Run: pnpm test
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { TestContext } from 'node:test';
import pugToHtmlPlugin from '../dist/index.js';
import type { PugToHtmlOptions } from '../dist/index.js';

const pug = createRequire(import.meta.url)('pug') as {
  compileFile: (file: string, options?: object) => (locals?: object) => string;
};

// The hooks the tests call directly, in the shapes Vite passes.
interface Hooks {
  configResolved(config: {
    command: 'build' | 'serve';
    cacheDir: string;
    logger?: { info: () => void; warn: (message: string) => void; error: () => void };
  }): void;
  buildStart(): void;
  buildEnd(error?: Error): void;
  closeBundle(): Promise<void>;
  configureServer(server: unknown): Promise<void>;
}
type TestPlugin = Hooks;

type Handlers = Record<string, (file: string) => Promise<void>>;

const handler = (handlers: Handlers, event: string) => {
  const fn = handlers[event];
  if (!fn) throw new Error(`no ${event} handler registered`);
  return fn;
};

const fakeServer = (handlers: Handlers, send: (message: unknown) => void = () => {}) => ({
  watcher: {
    add: () => {},
    on: (event: string, fn: (file: string) => Promise<void>) => Object.assign(handlers, { [event]: fn }),
  },
  ws: { send },
  config: { logger: { error: () => {} } },
});

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

let root: string;
let src: string;
let dest: string;

const write = (name: string, content: string) => {
  const file = path.join(src, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
};

const writePages = (count: number) => {
  write('layout.pug', 'html\n  body\n    include partials/header\n    block content\n');
  write('partials/header.pug', 'header(class=["a", "b"]) #{title || "none"}\n');
  for (let i = 0; i < count; i += 1) {
    write(`pages/page${i}.pug`, `extends ../layout\nblock content\n  p(data-n=${i}) page ${i} #{shout("x")}\n`);
  }
};

const writeParamsModule = () => {
  const file = path.join(root, 'params.cjs');
  writeFileSync(file, 'module.exports = { PARAMS: { shout: (s) => s.toUpperCase() } };\n');
  return { path: file, exportName: 'PARAMS' };
};

const createPlugin = (options: Partial<PugToHtmlOptions> = {}): TestPlugin => {
  const plugin = pugToHtmlPlugin({
    input: { pages: path.join(src, 'pages/*.pug') },
    dest,
    cacheDir: path.join(root, 'cache'),
    templateParamsModule: writeParamsModule(),
    ...options,
  });
  const hooks = plugin as unknown as TestPlugin;
  hooks.configResolved({ command: 'build', cacheDir: path.join(root, 'cache') });
  return hooks;
};

// The hooks in the order Vite calls them; `vite:prepare-out-dir` empties `dest` in between.
const runBuild = async (plugin: TestPlugin) => {
  plugin.buildStart();
  rmSync(dest, { recursive: true, force: true });
  plugin.buildEnd();
  await plugin.closeBundle();
};

const silenceConsole = (t: TestContext) => {
  t.mock.method(console, 'log', () => {});
};

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'pug-to-html-'));
  src = path.join(root, 'src');
  dest = path.join(root, 'dist');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

([false, 2] as const).forEach((workers) => {
  test(`build output equals pug.compileFile (workers: ${workers})`, async (t) => {
    silenceConsole(t);
    writePages(20);

    await runBuild(createPlugin({ workers }));

    for (let i = 0; i < 20; i += 1) {
      const expected = pug.compileFile(path.join(src, `pages/page${i}.pug`))({ shout: (s: string) => s.toUpperCase() });
      assert.equal(readFileSync(path.join(dest, `pages/page${i}.html`), 'utf8'), expected);
    }
  });

  test(`filters from filtersModule apply as in pug.compileFile (workers: ${workers})`, async (t) => {
    silenceConsole(t);
    writePages(20);
    write('pages/filtered.pug', 'div\n  :wrap(tag="em")\n    hello\n');
    const filtersFile = path.join(root, 'filters.mjs');
    writeFileSync(
      filtersFile,
      'export const FILTERS = { wrap: (text, { tag }) => `<${tag}>${text.toUpperCase()}</${tag}>` };\n',
    );

    await runBuild(createPlugin({ workers, filtersModule: { path: filtersFile, exportName: 'FILTERS' } }));

    const expected = pug.compileFile(path.join(src, 'pages/filtered.pug'), {
      filters: { wrap: (text: string, { tag }: { tag: string }) => `<${tag}>${text.toUpperCase()}</${tag}>` },
    })();
    assert.equal(expected, '<div><em>HELLO</em></div>');
    assert.equal(readFileSync(path.join(dest, 'pages/filtered.html'), 'utf8'), expected);
  });

  test(`a syntax error fails the build and names the file (workers: ${workers})`, async (t) => {
    silenceConsole(t);
    writePages(20);
    const broken = write('pages/broken.pug', 'p(class="unclosed"\n');

    await assert.rejects(runBuild(createPlugin({ workers })), (error: unknown) => {
      assert.match(errorMessage(error), /pug-to-html: failed to compile/);
      assert.ok(errorMessage(error).includes(broken));
      return true;
    });
  });

  test(`a render error names the pug file and line (workers: ${workers})`, async (t) => {
    silenceConsole(t);
    writePages(20);
    const broken = write('pages/broken.pug', 'p ok\np= missing.property\n');

    await assert.rejects(runBuild(createPlugin({ workers })), (error: unknown) => {
      assert.ok(errorMessage(error).includes(`${broken}:2`), errorMessage(error));
      assert.match(errorMessage(error), /missing/);
      return true;
    });
  });
});

test('an error in an included file names the page and the include', async (t) => {
  silenceConsole(t);
  writePages(20);
  write('partials/header.pug', 'header(\n');

  await assert.rejects(runBuild(createPlugin({ workers: 2 })), (error: unknown) => {
    assert.match(errorMessage(error), /pages\/page\d+\.pug/);
    assert.ok(errorMessage(error).includes(path.join(src, 'partials/header.pug')));
    return true;
  });
});

test('filterAliases and filterOptions reach the filter', async (t) => {
  silenceConsole(t);
  writePages(20);
  write('pages/aliased.pug', 'div\n  :w\n    hello\n');
  const filtersFile = path.join(root, 'filters.cjs');
  writeFileSync(filtersFile, 'module.exports = { wrap: (text, { tag }) => `<${tag}>${text}</${tag}>` };\n');

  // Like pug, filterOptions are keyed by the name written in the template, the alias here.
  const pugOptions = { filterAliases: { w: 'wrap' }, filterOptions: { w: { tag: 'b' } } };

  await runBuild(createPlugin({ workers: 2, filtersModule: filtersFile, pugOptions }));

  const expected = pug.compileFile(path.join(src, 'pages/aliased.pug'), {
    ...pugOptions,
    filters: { wrap: (text: string, { tag }: { tag: string }) => `<${tag}>${text}</${tag}>` },
  })();
  assert.equal(expected, '<div><b>hello</b></div>');
  assert.equal(readFileSync(path.join(dest, 'pages/aliased.html'), 'utf8'), expected);
});

test('a filters module that fails to import fails the build', async (t) => {
  silenceConsole(t);
  writePages(20);
  const plugin = createPlugin({ workers: 2, filtersModule: path.join(root, 'missing-filters.cjs') });

  await assert.rejects(runBuild(plugin), /missing-filters\.cjs/);
});

test('a failed bundle cancels the compilation and writes nothing', async (t) => {
  silenceConsole(t);
  writePages(20);
  const plugin = createPlugin({ workers: 2 });

  plugin.buildStart();
  plugin.buildEnd(new Error('bundle failed'));
  await plugin.closeBundle();

  assert.equal(existsSync(dest), false);
});

test('a failing template params module fails the build', async (t) => {
  silenceConsole(t);
  writePages(20);
  const plugin = createPlugin({ workers: 2, templateParamsModule: path.join(root, 'missing.cjs') });

  await assert.rejects(runBuild(plugin), /missing\.cjs/);
});

test('template params with functions are compiled on the main thread', async (t) => {
  silenceConsole(t);
  writePages(20);
  const plugin = createPlugin({
    workers: 2,
    templateParamsModule: undefined,
    templateParams: { shout: (s: string) => `${s}!` },
  });

  await runBuild(plugin);

  assert.match(readFileSync(path.join(dest, 'pages/page0.html'), 'utf8'), /page 0 x!/);
});

test('rejects invalid options', () => {
  const base = { input: { pages: 'x/*.pug' }, dest: '/tmp/x' };
  // Options a type-checked caller cannot pass, but a JavaScript caller can.
  const loose = (options: object) => pugToHtmlPlugin(options as PugToHtmlOptions);
  assert.throws(() => loose({ dest: '/tmp/x' }), /"input"/);
  assert.throws(() => loose({ input: {} }), /"dest"/);
  assert.throws(() => loose({ ...base, workers: -1 }), /"workers"/);
  assert.throws(() => loose({ ...base, onCollision: 'x' }), /"onCollision"/);
  assert.throws(() => loose({ ...base, reportOrphans: ['/a'] }), /"reportOrphans"/);
  assert.throws(() => loose({ ...base, input: { pages: {} } }), /"input.pages"/);
  assert.throws(() => loose({ ...base, input: { pages: { base: '/a', output: 'x' } } }), /"input.pages"/);
  assert.throws(() => loose({ ...base, input: { pages: { base: '/a', include: '/abs/*.pug' } } }), /relative/);
  assert.throws(() => loose({ ...base, input: { pages: { base: '/a', exclude: ['/abs/**'] } } }), /relative/);
  assert.throws(() => loose({ ...base, input: { pages: { base: '/a', include: '../b/*.pug' } } }), /inside "base"/);
  assert.throws(
    () => loose({ ...base, input: { pages: { base: '/a', include: 'x/../../b/*.pug' } } }),
    /inside "base"/,
  );
  assert.throws(() => loose({ ...base, input: { pages: 1 } }), /"input.pages"/);
  assert.throws(() => loose({ ...base, input: { pages: { base: '/a', excludes: 'x/**' } } }), /unknown key "excludes"/);
  assert.throws(() => loose({ ...base, pugOptions: { filters: {} } }), /filters.*"filtersModule"/);
  assert.throws(() => loose({ ...base, filtersModule: 'relative.js' }), /"filtersModule" must be an absolute/);
  assert.throws(() => loose({ ...base, templateParamsModule: 'relative.js' }), /absolute path/);
  assert.throws(() => loose({ ...base, templateParams: {}, templateParamsModule: '/abs.js' }), /not both/);
});

test('an input key cannot write outside dest', async (t) => {
  silenceConsole(t);
  writePages(1);
  const plugin = createPlugin({ input: { '../outside': path.join(src, 'pages/*.pug') } });

  assert.throws(() => plugin.buildStart(), /outside "dest"/);
});

test('dev compiles only the pages whose sources changed', async () => {
  writePages(3);
  const plugin = createPlugin();
  plugin.configResolved({ command: 'serve', cacheDir: path.join(root, 'cache') });
  const handlers: Handlers = {};
  const sent: any[] = [];
  const server = fakeServer(handlers, (m) => sent.push(m));

  await plugin.configureServer(server);
  const page0 = path.join(dest, 'pages/page0.html');
  const page1 = path.join(dest, 'pages/page1.html');
  assert.match(readFileSync(page0, 'utf8'), /page 0 X/);

  // Mark both outputs, then touch the source of one page: only that page is rewritten.
  writeFileSync(page0, 'stale');
  writeFileSync(page1, 'stale');
  const source = write('pages/page1.pug', 'p changed\n');
  await handler(handlers, 'change')(source);
  assert.equal(readFileSync(page0, 'utf8'), 'stale');
  assert.equal(readFileSync(page1, 'utf8'), '<p>changed</p>');
  assert.deepEqual([...sent], [{ type: 'full-reload' }]);

  // A broken template is reported to the client and does not throw.
  write('pages/page1.pug', 'p(\n');
  await handler(handlers, 'change')(source);
  assert.equal(sent[1]?.type, 'error');
  assert.ok(sent[1]?.err.message.includes(source));
});

const startDevServer = async (plugin: TestPlugin, send: (message: unknown) => void = () => {}): Promise<Handlers> => {
  plugin.configResolved({ command: 'serve', cacheDir: path.join(root, 'cache') });
  const handlers: Handlers = {};
  await plugin.configureServer(fakeServer(handlers, send));
  return handlers;
};

test('dev removes the html of a removed page and keeps the others', async () => {
  writePages(3);
  const handlers = await startDevServer(createPlugin());
  const removed = path.join(src, 'pages/page1.pug');

  rmSync(removed);
  await handler(handlers, 'unlink')(removed);

  assert.equal(existsSync(path.join(dest, 'pages/page1.html')), false);
  assert.equal(existsSync(path.join(dest, 'pages/page0.html')), true);
  assert.equal(existsSync(path.join(dest, 'pages/page2.html')), true);
});

test('dev does not remove the html of another plugin instance that shares the cache', async () => {
  writePages(1);
  write('tags/tag.pug', 'span tag\n');
  const tagsDest = path.join(root, 'dist-tags');
  await startDevServer(createPlugin({ input: { tags: path.join(src, 'tags/*.pug') }, dest: tagsDest }));

  await startDevServer(createPlugin());

  assert.equal(readFileSync(path.join(tagsDest, 'tags/tag.html'), 'utf8'), '<span>tag</span>');
  assert.equal(existsSync(path.join(dest, 'pages/page0.html')), true);
});

test('dev rewrites an html file that another page still writes', async (t) => {
  silenceConsole(t);
  t.mock.method(console, 'warn', () => {});
  writePages(1);
  const other = write('other/page0.pug', 'p other\n');
  const handlers = await startDevServer(
    createPlugin({ input: { pages: [path.join(src, 'pages/*.pug'), path.join(src, 'other/*.pug')] } }),
  );
  const html = path.join(dest, 'pages/page0.html');

  assert.equal(readFileSync(html, 'utf8'), '<p>other</p>');

  rmSync(other);
  await handler(handlers, 'unlink')(other);

  assert.match(readFileSync(html, 'utf8'), /page 0 X/);
});

test('two pages that write the same html file are reported once', async (t) => {
  silenceConsole(t);
  writePages(1);
  write('other/page0.pug', 'p other\n');
  const warnings: string[] = [];
  const plugin = createPlugin({
    workers: false,
    onCollision: 'warn',
    input: { pages: [path.join(src, 'pages/*.pug'), path.join(src, 'other/*.pug')] },
  });
  plugin.configResolved({
    command: 'build',
    cacheDir: path.join(root, 'cache'),
    logger: { info: () => {}, warn: (m) => void warnings.push(m), error: () => {} },
  });

  await runBuild(plugin);
  await runBuild(plugin);

  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /both write .*page0\.html/);
});

const clashingInput = () => ({ pages: [path.join(src, 'pages/*.pug'), path.join(src, 'other/*.pug')] });

test('a collision fails the build by default', async (t) => {
  silenceConsole(t);
  writePages(1);
  write('other/page0.pug', 'p other\n');
  const plugin = createPlugin({ workers: false, input: clashingInput() });

  await assert.rejects(runBuild(plugin), /both write .*page0\.html/);
});

test('a collision only warns in dev by default', async (t) => {
  t.mock.method(console, 'warn', () => {});
  writePages(1);
  write('other/page0.pug', 'p other\n');

  await startDevServer(createPlugin({ input: clashingInput() }));

  assert.equal(existsSync(path.join(dest, 'pages/page0.html')), true);
});

test("onCollision: 'error' fails the dev start", async () => {
  writePages(1);
  write('other/page0.pug', 'p other\n');

  await assert.rejects(
    startDevServer(createPlugin({ input: clashingInput(), onCollision: 'error' })),
    /both write .*page0\.html/,
  );
});

test("a collision created in dev with onCollision: 'error' is shown in the overlay and clears after the fix", async () => {
  writePages(1);
  const sent: any[] = [];
  const handlers = await startDevServer(createPlugin({ input: clashingInput(), onCollision: 'error' }), (m) =>
    sent.push(m),
  );

  const other = write('other/page0.pug', 'p other\n');
  await handler(handlers, 'add')(other);
  assert.equal(sent[0]?.type, 'error');
  assert.match(sent[0]?.err.message, /both write .*page0\.html/);

  rmSync(other);
  await handler(handlers, 'unlink')(other);
  assert.deepEqual(sent[1], { type: 'full-reload' });
  assert.match(readFileSync(path.join(dest, 'pages/page0.html'), 'utf8'), /page 0 X/);
});

const writeNested = () => {
  write('layout.pug', 'block content\n');
  write('pages/cabinet/news/create.pug', 'extends ../../../layout\nblock content\n  p create\n');
  write('pages/index.pug', 'p index\n');
  write('pages/partials/form.pug', 'p form\n');
};

const buildWith = async (t: TestContext, input: PugToHtmlOptions['input']) => {
  silenceConsole(t);
  await runBuild(createPlugin({ workers: false, input }));
};

test('object input with flatten output', async (t) => {
  writeNested();
  await buildWith(t, { pages: { base: path.join(src, 'pages'), include: '**/*.pug' } });

  assert.equal(readFileSync(path.join(dest, 'pages/create.html'), 'utf8'), '<p>create</p>');
  assert.equal(existsSync(path.join(dest, 'pages/form.html')), true);
});

test('preserve output keeps the folders', async (t) => {
  writeNested();
  await buildWith(t, { pages: { base: path.join(src, 'pages'), output: 'preserve' } });

  assert.equal(readFileSync(path.join(dest, 'pages/cabinet/news/create.html'), 'utf8'), '<p>create</p>');
  assert.equal(existsSync(path.join(dest, 'pages/index.html')), true);
});

test('an output function names the file', async (t) => {
  writeNested();
  await buildWith(t, {
    pages: { base: path.join(src, 'pages'), output: (rel) => rel.replace(/\//g, '-').replace(/\.pug$/, '.html') },
  });

  assert.equal(existsSync(path.join(dest, 'pages/cabinet-news-create.html')), true);
});

test('exclude skips files', async (t) => {
  writeNested();
  await buildWith(t, { pages: { base: path.join(src, 'pages'), exclude: 'partials/**' } });

  assert.equal(existsSync(path.join(dest, 'pages/form.html')), false);
  assert.equal(existsSync(path.join(dest, 'pages/index.html')), true);
});

test('an output function cannot write outside its subfolder', async (t) => {
  silenceConsole(t);
  writeNested();
  const start = (output: (rel: string) => string) =>
    createPlugin({ workers: false, input: { pages: { base: path.join(src, 'pages'), output } } }).buildStart();

  assert.throws(() => start(() => '../amp/x.html'), /outside .*pages/);
  assert.throws(() => start(() => ''), /empty/);
  assert.throws(() => start(() => '/abs/x.html'), /relative/);
});

test('negated globs in an array still exclude', async (t) => {
  writeNested();
  await buildWith(t, { pages: [path.join(src, 'pages/**/*.pug'), `!${path.join(src, 'pages/partials/**')}`] });

  assert.equal(existsSync(path.join(dest, 'pages/form.html')), false);
  assert.equal(existsSync(path.join(dest, 'pages/create.html')), true);
});

test('a relative base resolves from the cwd', async (t) => {
  writeNested();
  const cwd = process.cwd();
  process.chdir(root);
  try {
    await buildWith(t, { pages: { base: 'src/pages', output: 'preserve' } });
  } finally {
    process.chdir(cwd);
  }

  assert.equal(existsSync(path.join(dest, 'pages/cabinet/news/create.html')), true);
});

const writeUnderscored = () => {
  write('pages/index.pug', 'p index\n');
  write('pages/_form.pug', 'p form\n');
  write('pages/_parts/field.pug', 'p field\n');
};

test('files and folders starting with _ are not pages', async (t) => {
  writeUnderscored();
  await buildWith(t, { pages: path.join(src, 'pages/**/*.pug') });
  assert.equal(existsSync(path.join(dest, 'pages/index.html')), true);
  assert.equal(existsSync(path.join(dest, 'pages/_form.html')), false);
  assert.equal(existsSync(path.join(dest, 'pages/field.html')), false);

  rmSync(dest, { recursive: true, force: true });
  await buildWith(t, { pages: { base: path.join(src, 'pages'), output: 'preserve' } });
  assert.equal(existsSync(path.join(dest, 'pages/index.html')), true);
  assert.equal(existsSync(path.join(dest, 'pages/_form.html')), false);
  assert.equal(existsSync(path.join(dest, 'pages/_parts/field.html')), false);
});

test('a _ folder above the glob does not hide pages', async (t) => {
  src = path.join(root, '_work/src');
  write('pages/index.pug', 'p index\n');
  await buildWith(t, { pages: path.join(src, 'pages/*.pug') });
  assert.equal(existsSync(path.join(dest, 'pages/index.html')), true);

  rmSync(dest, { recursive: true, force: true });
  await buildWith(t, { pages: { base: path.join(src, 'pages') } });
  assert.equal(existsSync(path.join(dest, 'pages/index.html')), true);
});

test('ignoreUnderscore: false compiles _ files', async (t) => {
  silenceConsole(t);
  writeUnderscored();
  await runBuild(
    createPlugin({ workers: false, ignoreUnderscore: false, input: { pages: path.join(src, 'pages/**/*.pug') } }),
  );

  assert.equal(existsSync(path.join(dest, 'pages/_form.html')), true);
  assert.equal(existsSync(path.join(dest, 'pages/field.html')), true);
});

const writeWithOrphans = () => {
  writePages(2);
  write('pages/_dead.pug', 'p dead\n');
  write('dead-layout.pug', 'block content\n');
};

const captureWarnings = (plugin: TestPlugin, command: 'build' | 'serve' = 'build') => {
  const warnings: string[] = [];
  plugin.configResolved({
    command,
    cacheDir: path.join(root, 'cache'),
    logger: { info: () => {}, warn: (m) => void warnings.push(m), error: () => {} },
  });
  return warnings;
};

const orphanWarnings = (warnings: string[]) => warnings.filter((w) => w.includes('no page uses'));

test('build reports pug files no page uses', async () => {
  writeWithOrphans();
  const plugin = createPlugin({ workers: false, reportOrphans: { roots: [src] } });
  const warnings = captureWarnings(plugin);

  await runBuild(plugin);

  const [report, ...rest] = orphanWarnings(warnings);
  assert.equal(rest.length, 0);
  assert.match(report ?? '', /_dead\.pug/);
  assert.match(report ?? '', /dead-layout\.pug/);
  assert.doesNotMatch(report ?? '', /[^-]layout\.pug|header\.pug|page0/);
});

test("reportOrphans: true scans the entries' roots", async () => {
  writeWithOrphans();
  const plugin = createPlugin({ reportOrphans: true });
  const warnings = captureWarnings(plugin);

  await runBuild(plugin);

  const [report] = orphanWarnings(warnings);
  assert.match(report ?? '', /_dead\.pug/);
  assert.doesNotMatch(report ?? '', /dead-layout\.pug/);
});

test('a partial used by another entry is not an orphan', async () => {
  writePages(1);
  write('partials/amp-only.pug', 'p amp\n');
  write('amp/a.pug', 'include ../partials/amp-only\n');
  write('dead.pug', 'p dead\n');
  const plugin = createPlugin({
    workers: false,
    input: { pages: path.join(src, 'pages/*.pug'), amp: path.join(src, 'amp/*.pug') },
    reportOrphans: { roots: [src] },
  });
  const warnings = captureWarnings(plugin);

  await runBuild(plugin);

  const [report] = orphanWarnings(warnings);
  assert.match(report ?? '', /dead\.pug/);
  assert.doesNotMatch(report ?? '', /amp-only/);
});

test('dev reports orphans once until the list changes', async () => {
  writeWithOrphans();
  const plugin = createPlugin({ reportOrphans: true });
  const warnings = captureWarnings(plugin, 'serve');
  const handlers: Handlers = {};
  await plugin.configureServer(fakeServer(handlers));
  assert.equal(orphanWarnings(warnings).length, 1);

  const page = path.join(src, 'pages/page0.pug');
  await handler(handlers, 'change')(page);
  assert.equal(orphanWarnings(warnings).length, 1);

  const added = write('pages/_more.pug', 'p more\n');
  await handler(handlers, 'add')(added);
  assert.equal(orphanWarnings(warnings).length, 2);
  assert.match(orphanWarnings(warnings)[1] ?? '', /_more\.pug/);
});

test('no orphan report without the option', async () => {
  writeWithOrphans();
  const plugin = createPlugin({ workers: false });
  const warnings = captureWarnings(plugin);

  await runBuild(plugin);

  assert.equal(orphanWarnings(warnings).length, 0);
});

test("dev watches the entries' roots", async () => {
  // Only a subfolder holds pages, so a sibling subfolder created later is seen only through the root.
  write('pages/cabinet/index.pug', 'p cabinet\n');
  const plugin = createPlugin({ input: { pages: { base: path.join(src, 'pages') } } });
  plugin.configResolved({ command: 'serve', cacheDir: path.join(root, 'cache') });
  const watched: string[] = [];
  const server = { ...fakeServer({}), watcher: { add: (dir: string) => void watched.push(dir), on: () => {} } };

  await plugin.configureServer(server);

  assert.ok(watched.includes(path.join(src, 'pages')));
});

test('dev removes the old html when a page moves to another output path', async () => {
  writeNested();
  const base = path.join(src, 'pages');
  await startDevServer(createPlugin({ input: { pages: { base, output: 'flatten' } } }));
  const old = path.join(dest, 'pages/create.html');
  assert.equal(existsSync(old), true);

  await startDevServer(createPlugin({ input: { pages: { base, output: 'preserve' } } }));

  assert.equal(existsSync(path.join(dest, 'pages/cabinet/news/create.html')), true);
  assert.equal(existsSync(old), false);
});

test('a collision that comes back is reported again', async () => {
  writePages(1);
  const plugin = createPlugin({ input: clashingInput() });
  const warnings = captureWarnings(plugin, 'serve');
  const handlers: Handlers = {};
  await plugin.configureServer(fakeServer(handlers));
  const collisions = () => warnings.filter((w) => w.includes('both write'));

  const other = write('other/page0.pug', 'p other\n');
  await handler(handlers, 'add')(other);
  await handler(handlers, 'change')(other);
  assert.equal(collisions().length, 1);

  rmSync(other);
  await handler(handlers, 'unlink')(other);
  write('other/page0.pug', 'p other\n');
  await handler(handlers, 'add')(other);
  assert.equal(collisions().length, 2);
});

test('the orphan report skips node_modules', async () => {
  writeWithOrphans();
  write('node_modules/pkg/fixture.pug', 'p fixture\n');
  const plugin = createPlugin({ workers: false, reportOrphans: { roots: [src] } });
  const warnings = captureWarnings(plugin);

  await runBuild(plugin);

  const [report] = orphanWarnings(warnings);
  assert.match(report ?? '', /_dead\.pug/);
  assert.doesNotMatch(report ?? '', /fixture\.pug/);
});
