#!/usr/bin/env node
// techweave-gates — run the static gates against the repository in the working
// directory.
//
//   techweave-gates              every check the config enables
//   techweave-gates tenancy      one check by name
//   techweave-gates --root ../x  check a different repo
//   techweave-gates --config f   use a config from outside that repo — this is how
//                                the extraction is dry-run against the repository it
//                                came from, without modifying it
//
// Exit: 0 clean · 1 violations · 2 could not check.
// See src/core/report.mjs for why the third one exists.

import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { repoRoot } from "../src/core/walk.mjs";
import { loadConfig, normalise, ConfigError } from "../src/config.mjs";
import { report, raise, EXIT } from "../src/core/report.mjs";
import * as tenantScoping from "../src/checks/tenant-scoping.mjs";
import * as maxRows from "../src/checks/max-rows.mjs";
import * as platformGuard from "../src/checks/platform-guard.mjs";
import * as moduleBoundaries from "../src/checks/module-boundaries.mjs";
import * as sharedSchema from "../src/checks/shared-schema.mjs";
import * as designTokens from "../src/checks/design-tokens.mjs";

const CHECKS = new Map([
  [tenantScoping.NAME, tenantScoping],
  [maxRows.NAME, maxRows],
  [platformGuard.NAME, platformGuard],
  [moduleBoundaries.NAME, moduleBoundaries],
  [sharedSchema.NAME, sharedSchema],
  [designTokens.NAME, designTokens],
]);

function parseArgs(argv) {
  const names = [];
  let root = null;
  let config = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root") root = argv[++i];
    else if (argv[i] === "--config") config = argv[++i];
    else if (argv[i] === "--help" || argv[i] === "-h") return { help: true };
    else names.push(argv[i]);
  }
  return { names, root, config };
}

const { names, root: rootArg, config: configArg, help } = parseArgs(process.argv.slice(2));

if (help) {
  console.log(
    [
      "techweave-gates [check...] [--root <dir>] [--config <file>]",
      "",
      `checks: ${[...CHECKS.keys()].join(", ")}`,
      "exit:   0 clean · 1 violations · 2 could not check",
    ].join("\n"),
  );
  process.exit(EXIT.CLEAN);
}

const root = repoRoot(rootArg ?? process.cwd());

let cfg;
try {
  if (configArg) {
    const mod = await import(pathToFileURL(resolve(configArg)).href);
    cfg = normalise(mod.default ?? mod.config ?? {});
  } else {
    cfg = await loadConfig(root);
  }
} catch (error) {
  // A missing or invalid config is CANNOT_CHECK, never a pass — the whole point of
  // the third exit code. Running with defaults against unknown search directories
  // would report a clean tree it never read.
  console.error(`✗ gates: COULD NOT CHECK — ${error.message}`);
  if (!(error instanceof ConfigError)) console.error(error.stack);
  process.exitCode = EXIT.CANNOT_CHECK;
  process.exit();
}

const selected = names.length ? names : [...CHECKS.keys()];
const unknown = selected.filter((n) => !CHECKS.has(n));
if (unknown.length) {
  console.error(`✗ gates: unknown check(s): ${unknown.join(", ")}`);
  console.error(`  available: ${[...CHECKS.keys()].join(", ")}`);
  process.exitCode = EXIT.CANNOT_CHECK;
  process.exit();
}

console.log(`gates: ${root}`);
for (const name of selected) {
  try {
    report(await CHECKS.get(name).run(root, cfg));
  } catch (error) {
    // An engine that throws is a tooling fault, not a clean run.
    console.error(`✗ ${name}: COULD NOT CHECK — ${error.message}`);
    console.error(error.stack);
    raise(EXIT.CANNOT_CHECK);
  }
}
