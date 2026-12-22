import { globSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');

/**
 * Published packages with a curated public API, relative to the repo root.
 * Discovered from disk so a new package falls under the script contracts as
 * soon as it has an API Extractor config.
 */
export const API_EXTRACTOR_PACKAGE_DIRS = globSync(
  '{apps,libs,plugins}/*/api-extractor.{build,report}.json',
  { cwd: root },
)
  .map((file) => path.dirname(file).split(path.sep).join('/'))
  .filter((dir, index, dirs) => dirs.indexOf(dir) === index)
  .sort();
