// Facts read from the Vercel API, compared against the manifest. READ-ONLY, and the
// boundary is structural: this module contains no POST, PUT, PATCH or DELETE, and env
// variables are listed WITHOUT decryption — names, targets and types only, never
// values. Verifying that APP_ENCRYPTION_KEY exists does not require reading it.
//
// THE TOKEN IS OPERATOR-HELD. It comes from VERCEL_TOKEN in the environment of whoever
// runs the check, and its absence is CANNOT_CHECK — never a pass, and never a prompt
// to store one somewhere central. A read credential in a laptop's session beats a
// stored credential anywhere.

import { outcome, driftItem } from "../core/report.mjs";

export const SOURCE = "vercel";
const API = "https://api.vercel.com";

async function get(path, token, fetchImpl) {
  const res = await fetchImpl(`${API}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GET ${path} -> ${res.status} ${body.slice(0, 140)}`);
  }
  return res.json();
}

export async function check(root, envName, env, { token, fetchImpl = fetch } = {}) {
  if (!env.vercel) return null;
  const declared = env.vercel;

  if (!token) {
    return outcome({
      source: SOURCE,
      skipped: [
        {
          field: `${declared.team}/${declared.project}`,
          reason:
            "no VERCEL_TOKEN in the environment. This is not a pass — set a read-scoped " +
            "token for this run; the check never stores one",
        },
      ],
    });
  }

  const q = `slug=${encodeURIComponent(declared.team)}`;
  let project;
  try {
    project = await get(`/v9/projects/${encodeURIComponent(declared.project)}?${q}`, token, fetchImpl);
  } catch (error) {
    return outcome({
      source: SOURCE,
      skipped: [{ field: `${declared.team}/${declared.project}`, reason: error.message }],
    });
  }

  const checked = [];
  const drift = [];
  const skipped = [];

  // REGION. The one fact that started this whole package: silently wrong for years,
  // and the value ApplicationManager's deploy target wants recorded as VERIFIED.
  const actualRegion = project.serverlessFunctionRegion ?? null;
  if (actualRegion === declared.region) checked.push("region");
  else {
    drift.push(
      driftItem(
        "vercel region",
        declared.region,
        actualRegion,
        "record what is VERIFIED in ApplicationManager (set_deploy_target), then fix " +
          "whichever side is wrong — a region mismatch is silent latency for every user",
      ),
    );
  }

  if (declared.nodeVersion) {
    if (project.nodeVersion === declared.nodeVersion) checked.push("nodeVersion");
    else drift.push(driftItem("vercel nodeVersion", declared.nodeVersion, project.nodeVersion ?? null));
  }

  // ENV VARS — names and placement only. `decrypt` is never sent, so values cannot
  // arrive here even by accident.
  if (env.env) {
    let vars;
    try {
      const listing = await get(
        `/v10/projects/${encodeURIComponent(declared.project)}/env?${q}`,
        token,
        fetchImpl,
      );
      vars = listing.envs ?? [];
    } catch (error) {
      skipped.push({ field: "env vars", reason: error.message });
      vars = null;
    }

    if (vars) {
      const inTarget = (v) => (v.target ?? []).includes(envName) || (v.target ?? []).includes("production");
      const names = new Set(vars.filter(inTarget).map((v) => v.key));

      for (const name of [...env.env.required, ...env.env.public]) {
        if (names.has(name)) checked.push(`env:${name}`);
        else {
          drift.push(
            driftItem(
              `env ${name}`,
              "configured",
              "missing",
              name === "POSTURE_READ_TOKEN"
                ? "set it from a FILE, not a shell pipe — a piped token gains a trailing " +
                    "\\r and the constant-time compare 401s forever; then redeploy"
                : "vercel env add, then redeploy — env changes only apply on the next deployment",
            ),
          );
        }
      }

      // The leak-by-definition check: a name that must never be public, appearing
      // with the prefix that MEANS published to the browser bundle.
      for (const name of env.env.neverPublic) {
        const leaked = [...names].filter((k) => k === `NEXT_PUBLIC_${name}` || (k.startsWith("NEXT_PUBLIC_") && k.includes(name)));
        if (leaked.length) {
          drift.push(
            driftItem(
              `env ${name}`,
              "server-only",
              `present as ${leaked.join(", ")}`,
              "the NEXT_PUBLIC_ prefix ships the value in the browser bundle — that is " +
                "what the prefix means. Rotate the secret; removing the variable does " +
                "not un-publish past bundles",
            ),
          );
        } else checked.push(`neverPublic:${name}`);
      }
    }
  }

  return outcome({ source: SOURCE, checked, drift, skipped });
}
