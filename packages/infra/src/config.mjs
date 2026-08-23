// The per-repo manifest contract: `infra.config.mjs` at the repository root.
//
// The manifest declares desired state PER ENVIRONMENT, because the one concrete
// obstacle this package was designed against is a config file that hardcodes
// production values: a supabase config whose auth site_url points at the production
// domain makes every clone of that environment authenticate against production. A
// manifest with per-environment resolution is what makes "clone dev into prod" a
// config change instead of a hunt.
//
// TWO RULES ABOUT SECRETS, both structural:
//
//   1. Env vars are declared BY NAME AND CLASS, never by value. The manifest asserts
//      that APP_ENCRYPTION_KEY exists as a server-side variable; it never contains
//      one. That keeps the manifest safe to commit — the `{ configured: true }` rule
//      applied to infrastructure.
//   2. `neverPublic` names the variables whose appearance with a NEXT_PUBLIC_ prefix
//      is a leak by definition: the prefix MEANS published to the browser bundle.

import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { existsSync } from "node:fs";

export const MANIFEST_FILENAME = "infra.config.mjs";

class ManifestError extends Error {}

const ENV_DEFAULTS = {
  url: null, // the environment's public origin, e.g. https://app.example.com
  vercel: null, // { team, project, region, nodeVersion? } — omit to skip the Vercel source
  supabase: null, // { config?, maxRows?, schemas?, siteUrl? } — omit to skip local checks
  env: null, // { required?, public?, neverPublic? } — names only, never values
  endpoints: { version: "/api/version", posture: "/api/posture" },
};

function requireNames(field, value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((n) => typeof n !== "string" || !n.trim())) {
    throw new ManifestError(`${field} must be a list of variable NAMES`);
  }
  // The one mistake this contract exists to make impossible: a value where a name
  // belongs. Nothing resembling an assignment or a secret is accepted as a name.
  const suspicious = value.filter((n) => /[=\s]/.test(n) || n.length > 80);
  if (suspicious.length) {
    throw new ManifestError(
      `${field} entries must be names, and these do not look like names: ` +
        `${suspicious.map((s) => JSON.stringify(s.slice(0, 40))).join(", ")}. ` +
        `The manifest never carries a value — it asserts existence, not content.`,
    );
  }
  return value;
}

export function normalise(raw = {}) {
  const envs = raw.environments;
  if (!envs || typeof envs !== "object" || Object.keys(envs).length === 0) {
    throw new ManifestError(
      "the manifest needs an `environments` object with at least one environment " +
        "(usually `production`) — per-environment resolution is the whole point",
    );
  }
  const out = {};
  for (const [name, rawEnv] of Object.entries(envs)) {
    const env = { ...ENV_DEFAULTS, ...rawEnv };
    env.endpoints = { ...ENV_DEFAULTS.endpoints, ...(rawEnv.endpoints ?? {}) };

    if (env.vercel) {
      const v = env.vercel;
      // Both or neither, same reason register_application enforces it: a project name
      // is only unique within a team, so half a target is a guess — and guesses
      // against a fail-forward CLI create projects instead of failing.
      if (!v.team || !v.project) {
        throw new ManifestError(
          `environments.${name}.vercel needs both team and project — a project name ` +
            `is only unique within its team`,
        );
      }
      if (!v.region) {
        throw new ManifestError(
          `environments.${name}.vercel.region is required, deliberately: an unstated ` +
            `region is the silent multi-year problem this manifest exists to catch`,
        );
      }
    }

    if (env.env) {
      env.env = {
        required: requireNames(`environments.${name}.env.required`, env.env.required),
        public: requireNames(`environments.${name}.env.public`, env.env.public),
        neverPublic: requireNames(`environments.${name}.env.neverPublic`, env.env.neverPublic),
      };
      const misfiled = env.env.required.filter((n) => n.startsWith("NEXT_PUBLIC_"));
      if (misfiled.length) {
        throw new ManifestError(
          `environments.${name}.env.required contains NEXT_PUBLIC_ names ` +
            `(${misfiled.join(", ")}) — those belong in env.public. The split is the ` +
            `check: required names must be server-side, public names are browser-visible.`,
        );
      }
    }

    if (env.supabase && !env.supabase.config) env.supabase.config = "supabase/config.toml";
    out[name] = env;
  }
  return { environments: out };
}

/** Load `infra.config.mjs` from the repo root. Missing is an error, never a default. */
export async function loadManifest(root) {
  const path = join(root, MANIFEST_FILENAME);
  if (!existsSync(path)) {
    throw new ManifestError(
      `no ${MANIFEST_FILENAME} at ${root} — a verifier with nothing declared would ` +
        `verify nothing and report success`,
    );
  }
  const mod = await import(pathToFileURL(path).href);
  return normalise(mod.default ?? mod.config ?? {});
}

export { ManifestError };
