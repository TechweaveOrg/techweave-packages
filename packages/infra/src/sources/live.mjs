// Facts probed from the DEPLOYED application, because a manifest agreeing with a
// config file proves intent, not reality. Two endpoints, two different assertions:
//
//   /api/version   must answer 200 with JSON carrying a version. This is what lets
//                  anything downstream ask "what is actually serving" — drift
//                  detection is impossible without it, and a fail-closed middleware
//                  that forgot to exempt it turns every deploy into a guess.
//
//   /api/posture   must EXIST and must REFUSE an unauthenticated request. Both halves
//                  matter and they fail in opposite directions: a 404 means the six
//                  configuration checks are being SKIPPED, not passed; a 200 with no
//                  token means the posture report — which enumerates weaknesses — is
//                  public. 401 or 403 is the only healthy answer.
//
// Probes are anonymous GETs with a timeout. Nothing here authenticates, so nothing
// here needs a credential.

import { outcome, driftItem } from "../core/report.mjs";

export const SOURCE = "live";

async function probe(url, fetchImpl, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: controller.signal, redirect: "manual" });
    let json = null;
    try {
      json = await res.clone().json();
    } catch {
      /* not JSON — the status still tells us things */
    }
    return { status: res.status, json };
  } finally {
    clearTimeout(timer);
  }
}

export async function check(root, envName, env, { fetchImpl = fetch } = {}) {
  if (!env.url) return null;
  const checked = [];
  const drift = [];
  const skipped = [];

  // --- /api/version --------------------------------------------------------
  if (env.endpoints.version) {
    const url = `${env.url}${env.endpoints.version}`;
    try {
      const { status, json } = await probe(url, fetchImpl);
      if (status === 200 && json && typeof json.version === "string") {
        checked.push(`version (${json.version})`);
      } else if (status === 200) {
        drift.push(
          driftItem("version endpoint", "JSON with a version field", `200 but no version in the body`),
        );
      } else {
        drift.push(
          driftItem(
            "version endpoint",
            "200 with a version",
            `HTTP ${status}`,
            status === 401 || status === 403 || status === 307 || status === 308
              ? "a fail-closed middleware is probably swallowing it — /api/version must be " +
                  "session-exempt, or every deploy verification is a guess"
              : "deploy it per the app-versioning skill",
          ),
        );
      }
    } catch (error) {
      skipped.push({ field: "version endpoint", reason: `${url}: ${error.message}` });
    }
  }

  // --- /api/posture --------------------------------------------------------
  if (env.endpoints.posture) {
    const url = `${env.url}${env.endpoints.posture}`;
    try {
      const { status } = await probe(url, fetchImpl);
      if (status === 401 || status === 403) {
        checked.push("posture (present, refuses anonymous)");
      } else if (status === 404) {
        drift.push(
          driftItem(
            "posture endpoint",
            "present, refusing anonymous requests",
            "404 — not deployed",
            "without it the six AM-CFG configuration checks are SKIPPED, not passed — " +
              "the guide has the SQL and the route handler",
          ),
        );
      } else if (status === 200) {
        drift.push(
          driftItem(
            "posture endpoint",
            "401/403 without a token",
            "200 — it answered an ANONYMOUS request",
            "the posture report enumerates configuration weaknesses; it must never be " +
              "public. Check the bearer comparison and the middleware exemption",
          ),
        );
      } else {
        drift.push(driftItem("posture endpoint", "401/403 without a token", `HTTP ${status}`));
      }
    } catch (error) {
      skipped.push({ field: "posture endpoint", reason: `${url}: ${error.message}` });
    }
  }

  return outcome({ source: SOURCE, checked, drift, skipped });
}
