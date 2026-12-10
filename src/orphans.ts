// Pug files that are neither pages nor included or extended by a page: forgotten partials and dead
// templates.
import { createRequire } from 'module';
import path from 'path';

const require = createRequire(import.meta.url);
const { globSync } = require('fast-glob') as typeof import('fast-glob');

/**
 * Sorted absolute paths of the `.pug` files under `roots` that are not in `used` (absolute paths).
 * `node_modules` is skipped: a root such as the project folder would list the packages' fixtures.
 */
export function findOrphans(roots: string[], used: Set<string>): string[] {
  const files = new Set(
    roots.flatMap((root) => globSync('**/*.pug', { cwd: root, absolute: true, ignore: ['**/node_modules/**'] })),
  );
  return [...files]
    .map((file) => path.resolve(file))
    .filter((file) => !used.has(file))
    .sort();
}
