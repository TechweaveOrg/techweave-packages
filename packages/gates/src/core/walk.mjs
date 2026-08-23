// Source-tree walking, with a missing search root treated as a failure rather than
// as an empty result.
//
// WHY THAT MATTERS. One of the checks these engines came from wrapped its readdir in a
// try/catch that returned the accumulator on error, so a search directory that had been
// renamed produced zero files, zero violations and a green build. A check that cannot
// fail has told you nothing. Here a missing root throws, the caller converts it to
// EXIT.CANNOT_CHECK, and the run is honest about what it did not read.

import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const DEFAULT_SKIP = new Set(["node_modules", ".next", ".turbo", "dist", "build", ".git"]);
const DEFAULT_EXTENSIONS = [".ts", ".tsx", ".mts"];

/**
 * The consuming repository's root.
 *
 * Resolved from the working directory, because a gate runs from the repo it is
 * checking, not from wherever the package happens to be installed. The original
 * scripts derived it from `import.meta.url` with a Windows drive-letter fix
 * (`/C:/...` -> `C:/...`); that fix is not needed here, but it is why this is a
 * helper rather than an inline expression — the next person will wonder.
 */
export function repoRoot(cwd = process.cwd()) {
  return resolve(cwd);
}

/**
 * Every source file under `dir`, recursively.
 *
 * Test files are excluded: they deliberately construct the shapes these gates
 * refuse, and treating a fixture as a violation trains people to add exemptions.
 */
export function walk(
  dir,
  { skip = DEFAULT_SKIP, extensions = DEFAULT_EXTENSIONS, includeTests = false, out = [] } = {},
) {
  for (const entry of readdirSync(dir)) {
    if (skip.has(entry)) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      walk(path, { skip, extensions, includeTests, out });
    } else if (
      extensions.some((ext) => entry.endsWith(ext)) &&
      (includeTests || !/\.test\.(ts|tsx|mts)$/.test(entry))
    ) {
      out.push(path);
    }
  }
  return out;
}

/**
 * Walk every configured search directory.
 *
 * Throws naming the directory if one cannot be read, so the caller reports
 * CANNOT_CHECK rather than a clean run over a tree it never saw.
 */
export function walkAll(root, searchDirs, options = {}) {
  const files = [];
  for (const dir of searchDirs) {
    const full = join(root, dir);
    try {
      walk(full, { ...options, out: files });
    } catch (error) {
      throw new Error(`could not read search directory "${dir}": ${error.message}`);
    }
  }
  return files;
}
