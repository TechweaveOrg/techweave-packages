// Refuses a module importing another module, and platform code importing into one
// outside a declared mount point.
//
// WHY THIS EXISTS. In a modular monolith, every cross-module import removes a possible
// deployment: a module that imports another cannot be left out of a build without
// taking the other with it. Where some modules carry a client's daily operations and
// must stay independently deployable, that is not tidiness — it is the property the
// architecture exists to have.
//
// WHAT COUNTS AS AN EDGE. Static `import … from`, side-effect `import "x"`,
// `export … from` and dynamic `import("x")` all count. Each one is a build-time edge,
// which is what decides whether a module can be left out of a deployment.
//
// The rule is symmetric: a module may import platform code and its own files, nothing
// else. Platform code may import module code only at a declared mount point — a place
// whose entire job is attaching modules to the shell.

import { readFileSync } from "node:fs";
import { relative, resolve, dirname, join } from "node:path";
import { walkAll } from "../core/walk.mjs";
import { searchDirsFor } from "../config.mjs";
import { result } from "../core/report.mjs";

export const NAME = "boundaries";

/**
 * Compare paths without their extension.
 *
 * An import specifier never carries one (`./order-bridge`), while ownership entries
 * name real files (`…/order-bridge.ts`), so a single-file ownership entry would never
 * match an import of it. Trailing `/index` goes too, since `@/lib/cards` and
 * `@/lib/cards/index` are the same module.
 */
export function norm(path) {
  return path.replace(/\.(tsx?|mts)$/, "").replace(/\/index$/, "");
}

/**
 * Which module owns a path, or null for platform.
 *
 * LONGEST MATCH WINS, so a platform override inside module territory beats the
 * directory it sits in. That is what lets a genuinely shared pure model live inside a
 * module's folder without dragging the module into every deployment.
 */
export function ownerOf(rawPath, { modules, platformOverrides }) {
  const path = norm(rawPath);
  let best = null;
  let bestLength = 0;
  for (const override of Object.keys(platformOverrides)) {
    const o = norm(override);
    if (path === o && o.length > bestLength) {
      best = null;
      bestLength = o.length;
    }
  }
  for (const mod of modules) {
    for (const prefix of mod.owns) {
      const hit = prefix.endsWith("/") ? path.startsWith(prefix) : path === norm(prefix);
      if (hit && prefix.length > bestLength) {
        best = mod;
        bestLength = prefix.length;
      }
    }
  }
  return best;
}

/**
 * Resolve an import specifier to a repo-relative path, or null when it does not name a
 * file in this repo (a package, or a bare module).
 */
export function resolveSpecifier(spec, fromFile, root, aliases) {
  for (const [prefix, target] of Object.entries(aliases)) {
    if (spec.startsWith(prefix)) return `${target}${spec.slice(prefix.length)}`;
  }
  if (spec.startsWith("./") || spec.startsWith("../")) {
    return relative(root, resolve(dirname(join(root, fromFile)), spec))
      .split("\\")
      .join("/");
  }
  return null; // a workspace package, react, next, node:*, …
}

/** Every import specifier in a file, with the line it sits on. */
export function importsIn(text) {
  const found = [];
  const patterns = [
    /(?:^|\n)\s*import\s[^;]*?from\s*["']([^"']+)["']/g,
    /(?:^|\n)\s*import\s*["']([^"']+)["']/g,
    /(?:^|\n)\s*export\s[^;]*?from\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      found.push({ spec: m[1], line: text.slice(0, m.index).split("\n").length });
    }
  }
  return found;
}

/** Is the import at `line` (1-based) explicitly exempted? */
function exempted(lines, line, marker) {
  return [lines[line - 1], lines[line - 2], lines[line - 3]].some((l) =>
    (l ?? "").includes(marker),
  );
}

export async function run(root, cfg) {
  const b = cfg.boundaries;

  let files;
  try {
    files = walkAll(root, searchDirsFor(cfg, NAME), {
      skip: new Set(cfg.skipDirs),
      extensions: cfg.extensions,
      includeTests: true,
    });
  } catch (error) {
    return result({ name: NAME, cannotCheck: error.message });
  }

  // Not a pass. Zero files means the wrong working directory or a renamed search
  // root, and a check that examined nothing has told you nothing.
  if (files.length === 0) {
    return result({
      name: NAME,
      cannotCheck: "found no files to check — wrong working directory, or a renamed search root",
    });
  }

  if (b.modules.length === 0) {
    return result({
      name: NAME,
      cannotCheck: "no modules declared — with no territory defined every import is platform-to-platform",
    });
  }

  const violations = [];

  for (const absolute of files) {
    const path = relative(root, absolute).split("\\").join("/");
    let text;
    try {
      text = readFileSync(absolute, "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    const owner = ownerOf(path, b);

    for (const { spec, line } of importsIn(text)) {
      const target = resolveSpecifier(spec, path, root, b.aliases);
      if (!target) continue;
      const targetOwner = ownerOf(target, b);
      if (!targetOwner) continue; // importing platform is always fine
      if (owner && targetOwner.id === owner.id) continue; // within one module
      if (exempted(lines, line, b.exemptMarker)) continue;

      if (owner) {
        violations.push({
          file: path,
          line,
          kind: "cross-module-import",
          subject: `${owner.label ?? owner.id} imports ${targetOwner.label ?? targetOwner.id}`,
          snippet: `imports "${spec}"`,
          critical: Boolean(owner.critical || targetOwner.critical),
          hint:
            "cross-module features go through shared canonical data, a shared " +
            "package, or a URL. A deliberate exception needs a " +
            `"${b.exemptMarker}" comment stating why — and every one removes a ` +
            "possible deployment shape",
        });
      } else {
        if (Object.hasOwn(b.mountPoints, path)) continue;
        violations.push({
          file: path,
          line,
          kind: "platform-imports-module",
          subject: `platform code imports ${targetOwner.label ?? targetOwner.id}`,
          snippet: `imports "${spec}"`,
          critical: Boolean(targetOwner.critical),
          hint:
            "platform code may import a module only at a declared mount point. Add " +
            "one to boundaries.mountPoints with its reason, or move the shared part " +
            "out of the module",
        });
      }
    }
  }

  // A violation touching a module that must stay independently deployable is not the
  // same finding as one between two continuously-shipped modules. Report it first.
  violations.sort(
    (a, b2) =>
      Number(b2.critical) - Number(a.critical) ||
      a.file.localeCompare(b2.file) ||
      a.line - b2.line,
  );

  const criticalCount = b.modules.filter((m) => m.critical).length;
  return result({
    name: NAME,
    checked: files.length,
    violations: violations.map((v) => ({
      ...v,
      subject: v.critical ? `${v.subject} [CRITICAL MODULE]` : v.subject,
    })),
    summary:
      violations.length === 0 && criticalCount
        ? `${criticalCount} critical module(s) independently buildable`
        : null,
  });
}
