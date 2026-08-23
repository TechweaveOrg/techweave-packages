#!/usr/bin/env node
// techweave-infra — declare, then compare against reality. NEVER apply.
//
//   techweave-infra plan                 show declared vs actual (exit 0 unless a
//                                        source could not be read)
//   techweave-infra verify               fail on drift (exit 1) or on an unreadable
//                                        source (exit 2)
//   ... [--env production] [--root <dir>] [--config <file>]
//
// WHY THERE IS NO APPLY. Creation and mutation stay human acts, recorded reasons:
// `vercel link --yes` creates a project rather than failing when its guess is wrong,
// and a PreToolUse hook exists precisely to stop unattended project creation — being
// blocked means a mismatch was found. This tool makes the mismatch VISIBLE; a person
// makes the change; verify confirms it.
//
// The Vercel token comes from VERCEL_TOKEN in this process's environment, is used for
// GETs only, and its absence is reported as could-not-check rather than passed.

import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { loadManifest, normalise, ManifestError, runEnvironment, report, EXIT } from "../src/index.mjs";

function parseArgs(argv) {
  const out = { mode: null, env: "production", root: process.cwd(), config: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "plan" || a === "verify") out.mode = a;
    else if (a === "--env") out.env = argv[++i];
    else if (a === "--root") out.root = argv[++i];
    else if (a === "--config") out.config = argv[++i];
    else if (a === "--help" || a === "-h") out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help || !args.mode) {
  console.log(
    [
      "techweave-infra <plan|verify> [--env production] [--root <dir>] [--config <file>]",
      "",
      "plan    show declared vs actual; exits 0 unless a source could not be read",
      "verify  fail on drift (1) or an unreadable source (2)",
      "",
      "reads VERCEL_TOKEN from the environment for the Vercel source (GETs only)",
    ].join("\n"),
  );
  process.exit(args.help ? EXIT.CLEAN : EXIT.CANNOT_CHECK);
}

let manifest;
try {
  if (args.config) {
    const mod = await import(pathToFileURL(resolve(args.config)).href);
    manifest = normalise(mod.default ?? mod.config ?? {});
  } else {
    manifest = await loadManifest(resolve(args.root));
  }
} catch (error) {
  console.error(`✗ infra: COULD NOT CHECK — ${error.message}`);
  if (!(error instanceof ManifestError)) console.error(error.stack);
  process.exitCode = EXIT.CANNOT_CHECK;
  process.exit();
}

const env = manifest.environments[args.env];
if (!env) {
  console.error(
    `✗ infra: no environment "${args.env}" in the manifest — it declares: ` +
      Object.keys(manifest.environments).join(", "),
  );
  process.exitCode = EXIT.CANNOT_CHECK;
  process.exit();
}

console.log(`infra ${args.mode}: ${args.env} @ ${resolve(args.root)}`);
const outcomes = await runEnvironment(resolve(args.root), args.env, env, {
  vercelToken: process.env.VERCEL_TOKEN,
});
report(outcomes, { mode: args.mode });
