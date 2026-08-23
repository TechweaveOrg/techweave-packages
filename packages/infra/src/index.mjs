// @techweaveco/infra — programmatic entry point.
//
// The shape is deliberate: `runEnvironment` evaluates every declared source for one
// environment and returns outcomes; the CLI's plan/verify differ only in how they
// REPORT the same outcomes. Verification and severity are separate concerns, so a
// plan can never see different facts from the verify that follows it.

import * as local from "./sources/local.mjs";
import * as vercel from "./sources/vercel.mjs";
import * as live from "./sources/live.mjs";

export { loadManifest, normalise, MANIFEST_FILENAME, ManifestError } from "./config.mjs";
export { report, outcome, driftItem, raise, EXIT } from "./core/report.mjs";
export const sources = { local, vercel, live };

/**
 * Evaluate one environment against all its declared sources. A source with nothing
 * declared returns null and is dropped — verifying nothing is not the same as passing,
 * and it is not the same as failing either; it is simply absent from the report.
 */
export async function runEnvironment(root, envName, env, opts = {}) {
  const results = await Promise.all([
    local.check(root, envName, env),
    vercel.check(root, envName, env, { token: opts.vercelToken, fetchImpl: opts.fetchImpl ?? fetch }),
    live.check(root, envName, env, { fetchImpl: opts.fetchImpl ?? fetch }),
  ]);
  return results.filter(Boolean);
}
