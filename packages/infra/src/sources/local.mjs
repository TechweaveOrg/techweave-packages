// Facts read from the repository's own supabase config, compared against the manifest.
//
// WHY THESE THREE FACTS. Each one has a specific failure it exists to catch:
//
//   max_rows   the row ceiling every read gate judges against. If the file and the
//              manifest disagree, one of them was changed without the other — and the
//              gates read the file, so the manifest's ceiling is now a belief.
//   schemas    a new module schema that is not in [api].schemas serves 500s reading
//              "Invalid schema" — and `db push` applies migrations WITHOUT applying
//              config.toml, so this is a live incident class, not a hypothesis.
//   site_url   the clone trap. A config whose auth site_url is the production domain
//              makes every clone of the environment authenticate against production.
//              The manifest states what each environment's origin should be; this
//              check is what makes the difference visible before it is a login bug.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { outcome, driftItem } from "../core/report.mjs";

export const SOURCE = "local";

/** Minimal reads of the three facts. Anything unparseable is reported, not guessed. */
export function readSupabaseConfig(toml) {
  const maxRows = /^\s*max_rows\s*=\s*(\d+)/m.exec(toml);
  const siteUrl = /^\s*site_url\s*=\s*"([^"]*)"/m.exec(toml);
  const schemasBlock = /^\s*schemas\s*=\s*\[([\s\S]*?)\]/m.exec(toml);
  const schemas = schemasBlock
    ? [...schemasBlock[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
    : null;
  return {
    maxRows: maxRows ? Number(maxRows[1]) : null,
    siteUrl: siteUrl ? siteUrl[1] : null,
    schemas,
  };
}

export async function check(root, envName, env) {
  if (!env.supabase) return null; // nothing declared, nothing to compare

  const declared = env.supabase;
  let toml;
  try {
    toml = readFileSync(join(root, declared.config), "utf8");
  } catch (error) {
    return outcome({
      source: SOURCE,
      skipped: [{ field: declared.config, reason: `cannot read it: ${error.message}` }],
    });
  }

  const actual = readSupabaseConfig(toml);
  const checked = [];
  const drift = [];
  const skipped = [];

  if (declared.maxRows !== undefined && declared.maxRows !== null) {
    if (actual.maxRows === null) {
      skipped.push({ field: "max_rows", reason: `no max_rows found in ${declared.config}` });
    } else if (actual.maxRows !== declared.maxRows) {
      drift.push(
        driftItem(
          "supabase max_rows",
          declared.maxRows,
          actual.maxRows,
          "the row-ceiling gates judge reads against the FILE's value — change both together",
        ),
      );
    } else checked.push("max_rows");
  }

  if (declared.schemas) {
    if (actual.schemas === null) {
      skipped.push({ field: "[api].schemas", reason: `no schemas list found in ${declared.config}` });
    } else {
      const want = [...declared.schemas].sort().join(",");
      const have = [...actual.schemas].sort().join(",");
      if (want !== have) {
        drift.push(
          driftItem(
            "supabase [api].schemas",
            declared.schemas,
            actual.schemas,
            "db push applies migrations WITHOUT config.toml — a missing schema serves " +
              '500s reading "Invalid schema"; run the config push as well',
          ),
        );
      } else checked.push("schemas");
    }
  }

  // The environment's own origin is the reference — declaring siteUrl separately is
  // allowed but defaults to the environment URL, so the clone trap is caught even
  // when nobody thought to declare it.
  const wantSiteUrl = declared.siteUrl ?? env.url;
  if (wantSiteUrl) {
    if (actual.siteUrl === null) {
      skipped.push({ field: "auth site_url", reason: `no site_url found in ${declared.config}` });
    } else if (actual.siteUrl !== wantSiteUrl) {
      drift.push(
        driftItem(
          "supabase auth site_url",
          wantSiteUrl,
          actual.siteUrl,
          `this file authenticates ${envName} against ${actual.siteUrl} — the clone trap`,
        ),
      );
    } else checked.push("site_url");
  }

  return outcome({ source: SOURCE, checked, drift, skipped });
}
