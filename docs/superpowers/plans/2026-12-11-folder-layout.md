# Folder layout support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make moving pug pages between folders safe: fatal collisions, an object form of `input` with
`base/include/exclude/output`, the `_` convention, and an orphan report.

**Architecture:** Page discovery moves out of `src/index.ts` into `src/pages.ts` (resolve input entries → page
list). `index.ts` keeps caching, building and dev. Orphan detection is a pure function over the scanned files,
pages and dependencies.

**Tech Stack:** TypeScript, fast-glob, node:test.

**Spec:** `docs/superpowers/specs/2026-12-11-folder-layout-design.md`

## Global Constraints

- Every check: `mise run check` must pass. Tests run against `dist/`: `pnpm run build && pnpm test`.
- No new runtime dependencies. No lint suppressions.
- Error messages start with `pug-to-html: `.
- Conventional Commits.

## Review Focus

- A string-form glob under a parent folder named `_something` (e.g. `/home/_work/src/pages/*.pug`) still finds
  its pages: only segments below the glob's static prefix count. Test in Task 3.
- `!pattern` entries in an array keep excluding, as today. Test in Task 2.
- An `output` function that returns `../amp/x.html` (inside `dest`, outside `<dest>/<subfolder>`) throws. Test in Task 2.
- `onCollision: 'error'` in dev fails `configureServer` at start; a collision created while running is shown in
  the overlay, not a crash, and after the fix the page is rebuilt and a `full-reload` is sent. Test in Task 1.
- A partial used only by the pages of another entry is not an orphan. Test in Task 4.
- A subfolder created under a root while dev runs is watched: roots are added to the watcher. Test in Task 4.
- `base` given as a relative path is resolved from `process.cwd()`. Test in Task 2.

---

### Task 1: `onCollision`

**Files:** Modify `src/types.ts`, `src/index.ts` (`collectPages`), `test/plugin.test.ts`, `test/types.ts`, `README.md` (Options table, Safety).

**Interfaces:** Produces `PugToHtmlOptions.onCollision?: 'error' | 'warn'`.

- [ ] Tests:
  - `a collision fails the build by default`: two pages write `pages/page0.html`; `runBuild` rejects with `/both write .*page0\.html/`.
  - existing `two pages that write the same html file are reported once` passes `onCollision: 'warn'`.
  - `a collision only warns in dev by default`: dev start resolves, `pages/page0.html` exists.
  - `onCollision: 'error' fails the dev start`.
  - `a collision created in dev with onCollision: 'error' is shown in the overlay and clears after the fix`: start
    clean, add a clashing page, call the `add` handler → `ws.send` got `{ type: 'error' }`; remove it, call
    `unlink` → `ws.send` got `{ type: 'full-reload' }` and the html holds the original page.
  - `rejects invalid options`: `onCollision: 'x'` throws.
- [ ] Run, expect FAIL.
- [ ] Implement: resolve the mode in `collectPages` from `onCollision ?? (isBuild ? 'error' : 'warn')`; `'error'` throws `pug-to-html: <a> and <b> both write <html>`. Validate the option at creation.
- [ ] Build + test, expect PASS. Commit `feat: fail the build when two pages write the same html file`.

### Task 2: object form of `input` and `output`

**Files:** Create `src/pages.ts`. Modify `src/types.ts`, `src/index.ts`, tests, `README.md` (Usage, Options).

**Interfaces:**

- Produces in `src/types.ts`:
  `export interface PugToHtmlInput { base: string; include?: string | string[]; exclude?: string | string[]; output?: 'flatten' | 'preserve' | ((relPath: string) => string) }`;
  `input: Record<string, string | string[] | PugToHtmlInput>`.
- Produces in `src/pages.ts`:
  `export interface FoundPage { filePath: string; relOutput: string }` (`relOutput` relative to `<dest>/<subfolder>`),
  `export function findPages(entry: string | string[] | PugToHtmlInput, options: { ignoreUnderscore: boolean }): FoundPage[]`,
  `export function entryRoots(entry: string | string[] | PugToHtmlInput): string[]` (absolute roots: `base`, or the
  `base` of each positive task from `fg.generateTasks`, resolved from the cwd),
  `export function validateInputEntry(name: string, entry: unknown): void`.
- [ ] Tests:
  - `object input with flatten output`: `{ base: src/pages, include: '**/*.pug' }`, page in `cabinet/news/create.pug` → `dest/pages/create.html`.
  - `preserve output keeps the folders` → `dest/pages/cabinet/news/create.html`.
  - `an output function names the file` → `(rel) => rel.replace(/\//g, '-').replace(/\.pug$/, '.html')` → `dest/pages/cabinet-news-create.html`.
  - `exclude skips files` (`exclude: 'partials/**'`).
  - `an output function cannot write outside its subfolder`: `() => '../amp/x.html'` throws
    `/outside .*pages/`; `() => ''` and `() => '/abs/x.html'` throw too.
  - `negated globs in an array still exclude`.
  - `a relative base resolves from the cwd`.
  - `rejects invalid options`: `{ }` (no base), `output: 'x'`, `include: '/abs/*.pug'`, `exclude: ['/abs/**']`.
- [ ] Run, expect FAIL.
- [ ] Implement `src/pages.ts`. Object form: `globSync(include ?? '**/*.pug', { cwd: path.resolve(base), ignore: toArray(exclude), absolute: true })`, sorted; `relPath = path.relative(base, file)` with `/` separators; flatten → `basename.html`, preserve → `relPath` with `.pug` → `.html`, function → its return value. String/array form: as today (`globSync(pattern)`), flatten. `collectPages` in `index.ts` calls `findPages` and builds `htmlPath = path.resolve(destRoot, subfolder, relOutput)`; it throws unless `htmlPath` is inside `path.resolve(destRoot, subfolder)` (this replaces the outside-dest check; the existing `../x` key test still passes because the key itself resolves outside `dest`, keep that check too). Empty or absolute `relOutput` throws.
- [ ] Build + test PASS. Commit `feat: accept { base, include, exclude, output } as an input entry`.

### Task 3: `ignoreUnderscore`

**Files:** `src/pages.ts`, `src/types.ts`, `src/index.ts`, tests, `README.md`.

**Interfaces:** `PugToHtmlOptions.ignoreUnderscore?: boolean` (default `true`), passed to `findPages`.

- [ ] Tests:
  - `files and folders starting with _ are not pages`: `pages/_form.pug`, `pages/_parts/x.pug` with glob `pages/**/*.pug` → no html for them; same with the object form.
  - `a _ folder above the glob does not hide pages`: `src` under `root/_work/`, glob `.../_work/src/pages/*.pug` compiles.
  - `ignoreUnderscore: false compiles _ files`.
- [ ] Run, expect FAIL.
- [ ] Implement: a page is skipped when any segment of its path below its root starts with `_`. Roots come from `entryRoots` (`fg.generateTasks`, no hand parsing); a file belongs to the longest root that contains it.
- [ ] Build + test PASS. Commit `feat!: skip _-prefixed files and folders` with a `BREAKING CHANGE:` footer naming pages called `_x.pug`.

### Task 4: `reportOrphans`

**Files:** Create `src/orphans.ts`. Modify `src/index.ts`, `src/types.ts`, tests, `README.md`.

**Interfaces:**

- Consumes `entryRoots` from Task 2.
- Produces `export function findOrphans(roots: string[], used: Set<string>): string[]` (sorted absolute paths of `**/*.pug` under the roots not in `used`); `PugToHtmlOptions.reportOrphans?: boolean | { roots: string[] }` (default `false`; `true` → union of `entryRoots` of all entries; `{ roots }` → those, resolved from the cwd).
- [ ] Tests:
  - `build reports pug files no page uses`: `writePages(2)` plus `pages/_dead.pug` and `dead-layout.pug`, default input, `reportOrphans: { roots: [src] }` → one warning containing `_dead.pug` and `dead-layout.pug`, not `layout.pug` or `header.pug`.
  - `reportOrphans: true scans the entries' roots`: same files → warning has `_dead.pug`, not `dead-layout.pug`.
  - `a partial used by another entry is not an orphan`: entries `pages` and `amp`, `amp/a.pug` includes `partials/amp-only.pug`, roots `[src]` → no warning mentions `amp-only.pug`.
  - `dev reports orphans once until the list changes`: start → one warning; a `change` event with no change → no new warning; new orphan added → second warning.
  - `no report without the option`.
- [ ] Run, expect FAIL.
  - `dev watches the entries' roots`: the fake server's `watcher.add` records its argument; with an object input whose base is `src/pages`, it was called with `src/pages`.
- [ ] Implement: `used` = page files ∪ dependencies of all entries' pages (build: `RenderResult.dependencies`; dev: `cache.files[page].dependencies` after `compileStale`). Warn `pug-to-html: N pug files are not pages and no page uses them:` followed by one path per line, relative to `process.cwd()`. Dev keeps the last reported list joined and warns only when it differs. `collectWatchedDirs` also adds every entry root (and the orphan roots).
- [ ] Build + test PASS. Commit `feat: report pug files that no page uses`.

### Task 5: final check

- [ ] `test/types.ts` covers the object form, `onCollision`, `ignoreUnderscore`, `reportOrphans`.
- [ ] README: the head comment in `src/index.ts` and the README options table list the new options; Safety section updated.
- [ ] `mise run check` passes. Commit any doc fixes as `docs: ...`.
- [ ] Release is 0.2.0: `pnpm run release` computes it from `feat!`. Not run in this branch; the PR notes it.
