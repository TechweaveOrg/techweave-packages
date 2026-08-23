import { test } from "node:test";
import assert from "node:assert/strict";
import { normalise } from "../src/config.mjs";

test("a manifest with no environments is refused — verifying nothing is not passing", () => {
  assert.throws(() => normalise({}), /environments/);
});

test("vercel needs team AND project — a project name is only unique within its team", () => {
  assert.throws(
    () => normalise({ environments: { production: { vercel: { project: "x", region: "syd1" } } } }),
    /both team and project/,
  );
});

test("vercel region is required, deliberately", () => {
  assert.throws(
    () => normalise({ environments: { production: { vercel: { team: "t", project: "x" } } } }),
    /region is required/,
  );
});

test("env entries must be NAMES — anything resembling a value is refused", () => {
  assert.throws(
    () =>
      normalise({
        environments: {
          production: { env: { required: ["APP_ENCRYPTION_KEY=hunter2base64=="] } },
        },
      }),
    /never carries a value/,
  );
});

test("a NEXT_PUBLIC_ name in env.required is misfiled, and the split is the check", () => {
  assert.throws(
    () =>
      normalise({
        environments: {
          production: { env: { required: ["NEXT_PUBLIC_SUPABASE_URL"] } },
        },
      }),
    /belong in env\.public/,
  );
});

test("endpoints default to /api/version and /api/posture", () => {
  const m = normalise({ environments: { production: { url: "https://x.example" } } });
  assert.deepEqual(m.environments.production.endpoints, {
    version: "/api/version",
    posture: "/api/posture",
  });
});
