# Changelog

All notable changes to this project will be documented in this file. See [commit-and-tag-version](https://github.com/absolute-version/commit-and-tag-version) for commit guidelines.

## [0.2.0](https://github.com/imamatory/vite-plugin-pug-to-html/compare/v0.1.1...v0.2.0) (2026-12-10)

### ⚠ BREAKING CHANGES

* pages named _x.pug or in a _x/ folder are no longer compiled.
  Rename them or set ignoreUnderscore: false.

### Features

* accept { base, include, exclude, output } as an input entry ([9ac677e](https://github.com/imamatory/vite-plugin-pug-to-html/commit/9ac677e2626190b2a06431d449dde60a904e7b53))
* fail the build when two pages write the same html file ([036ab83](https://github.com/imamatory/vite-plugin-pug-to-html/commit/036ab8349f74c057107faa5310d8cdf3a4e1ac5e))
* report pug files that no page uses ([03ac0f5](https://github.com/imamatory/vite-plugin-pug-to-html/commit/03ac0f57a54cefd5a9db2dde9621b8a232d77960))
* skip _-prefixed files and folders ([6dc3dc7](https://github.com/imamatory/vite-plugin-pug-to-html/commit/6dc3dc78e2fdb6b9ca0e9f89326fae033f835247))

### Bug Fixes

* close the gaps found in review ([2419123](https://github.com/imamatory/vite-plugin-pug-to-html/commit/2419123852ae73869ce71ed6ff9fcf84775f7fc8))
* reject unknown keys in an object input entry ([8677e3d](https://github.com/imamatory/vite-plugin-pug-to-html/commit/8677e3d89430e0d15020ec52564e1071967ac72e))
* remove the old html when a page's output path changes in dev ([07847f2](https://github.com/imamatory/vite-plugin-pug-to-html/commit/07847f2f9346ec69f5cc734a40f8fa5553897596))
