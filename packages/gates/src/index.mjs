// @techweave/gates — programmatic entry point.
//
// The CLI in bin/ is the normal way to run these. This export exists so a repo can
// compose them into its own runner, and so the engines can be unit-tested without
// spawning a process.

export * as scan from "./core/scan.mjs";
export * as walk from "./core/walk.mjs";
export * as report from "./core/report.mjs";
export * as migrations from "./core/migrations.mjs";
export { loadConfig, normalise, DEFAULTS, CONFIG_FILENAME, ConfigError } from "./config.mjs";

import * as tenantScoping from "./checks/tenant-scoping.mjs";
import * as maxRows from "./checks/max-rows.mjs";
import * as platformGuard from "./checks/platform-guard.mjs";
import * as moduleBoundaries from "./checks/module-boundaries.mjs";
import * as sharedSchema from "./checks/shared-schema.mjs";
import * as designTokens from "./checks/design-tokens.mjs";

/** Every available check, keyed by the name its config and CLI argument use. */
export const checks = new Map([
  [tenantScoping.NAME, tenantScoping],
  [maxRows.NAME, maxRows],
  [platformGuard.NAME, platformGuard],
  [moduleBoundaries.NAME, moduleBoundaries],
  [sharedSchema.NAME, sharedSchema],
  [designTokens.NAME, designTokens],
]);

export { tenantScoping, maxRows, platformGuard, moduleBoundaries, sharedSchema, designTokens };
