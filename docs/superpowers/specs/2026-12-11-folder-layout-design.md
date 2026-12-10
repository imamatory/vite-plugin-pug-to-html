# Folder layout support: design

## Why

A Django project moves its pug pages into nested folders. Moves must be safe: a basename clash must stop the
build, a partial must not silently become a page, and forgotten or dead templates must be visible. Keeping the
folder structure in the output is for the second stage, when groups can be renamed one at a time.

## Approaches

- **Object form of an `input` entry** (chosen): `{ base, include, exclude, output }` next to the existing
  string/array form. `base` gives a root for relative paths (`preserve`), for the `_` convention and for the
  orphan scan.
- Plugin-level `exclude` / `output` options: rejected, one setting would apply to every subfolder, and the plain
  glob form has no base to preserve from.
- Leave the input as is and only add `onCollision`: rejected, does not cover partials next to pages.

## Design

1. `onCollision: 'error' | 'warn'`. Default: `'error'` in build, `'warn'` in dev. `'error'` throws with both pug
   paths and the html path.
2. `input[subfolder]` accepts `string | string[] | { base, include?, exclude?, output? }`.
   - `base`: directory, resolved to absolute. `include`: globs relative to `base`, default `**/*.pug`.
     `exclude`: globs relative to `base` (fast-glob `ignore`). Absolute `include`/`exclude` patterns are rejected.
   - String/array form keeps working; `!pattern` entries still exclude.
3. `ignoreUnderscore` (default `true`): files `_*.pug` and anything under a `_*/` folder are not pages. Only path
   segments below the base count (the object's `base`, or the base `fg.generateTasks` gives for a glob), so
   `/home/_work/...` is not affected. Breaking change for pages named `_x.pug`: minor bump in 0.x, noted in the changelog.
4. `output`: `'flatten'` (default, `<basename>.html`), `'preserve'` (path relative to `base`, `.pug` → `.html`),
   or `(relPath) => string` returning the path relative to `<dest>/<subfolder>`. Every output must stay inside
   `<dest>/<subfolder>` (not only `dest`): otherwise it overwrites another entry's files and the dev cleanup,
   which only removes files inside the entries' folders, never removes it. An empty or absolute result throws.
5. Removing html of gone pages in dev: already done in v0.1.1, no change. Works with `preserve` since outputs
   stay under `<dest>/<subfolder>`.
6. `reportOrphans: boolean | { roots: string[] }` (default `false`): `.pug` files under the roots that are
   neither pages nor dependencies of a page. `true` scans the entries' roots; `roots` sets a wider area (layouts
   and components outside the pages folder) without changing `base`, which `preserve` uses for output paths.
   Pages and dependencies of all entries count together: a partial used only by another entry is not an orphan.
   Build: dependencies from the compile results. Dev: from the cache after each compile, reported again only
   when the list changes. One warning listing the files.
7. Dev watches the entries' roots (recursive), not only the folders of found pages, so a new subfolder created
   while the server runs is picked up even when the root lies outside Vite's root.
8. Release: 0.2.0 (breaking change in 0.x), with a changelog entry from `pnpm run release`.

## Left to the builder (my calls)

- Option name `ignoreUnderscore`.
- Roots of the string form come from `fg.generateTasks`, not from parsing globs by hand.
- `output` functions run on the main thread only; workers never see them.
