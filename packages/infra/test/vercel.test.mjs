import { test } from "node:test";
import assert from "node:assert/strict";
import { normalise } from "../src/config.mjs";
import { check } from "../src/sources/vercel.mjs";

const ENV = normalise({
  environments: {
    production: {
      vercel: { team: "techweave", project: "app", region: "syd1", nodeVersion: "22.x" },
      env: {
        required: ["APP_ENCRYPTION_KEY", "POSTURE_READ_TOKEN"],
        public: ["NEXT_PUBLIC_SUPABASE_URL"],
        neverPublic: ["SUPABASE_SERVICE_ROLE_KEY"],
      },
    },
  },
}).environments.production;

/** A fake Vercel API. Records every URL so the read-only claim is testable. */
function fakeApi({ project, envs }) {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    const body = url.includes("/env?") ? { envs } : project;
    return { ok: true, status: 200, json: async () => body, text: async () => "" };
  };
  return { fetchImpl, urls };
}

const PROJECT = { serverlessFunctionRegion: "syd1", nodeVersion: "22.x" };
const VARS = [
  { key: "APP_ENCRYPTION_KEY", target: ["production"], type: "encrypted" },
  { key: "POSTURE_READ_TOKEN", target: ["production"], type: "encrypted" },
  { key: "NEXT_PUBLIC_SUPABASE_URL", target: ["production"], type: "plain" },
];

test("no token is COULD NOT CHECK, never a pass", async () => {
  const o = await check("/repo", "production", ENV, { token: undefined });
  assert.equal(o.skipped.length, 1);
  assert.match(o.skipped[0].reason, /not a pass/);
  assert.deepEqual(o.drift, []);
});

test("matching region, node version and env names check clean", async () => {
  const api = fakeApi({ project: PROJECT, envs: VARS });
  const o = await check("/repo", "production", ENV, { token: "t", fetchImpl: api.fetchImpl });
  assert.deepEqual(o.drift, []);
  assert.ok(o.checked.includes("region"));
  assert.ok(o.checked.includes("neverPublic:SUPABASE_SERVICE_ROLE_KEY"));
});

test("VALUES CANNOT ARRIVE: no request ever carries decrypt", async () => {
  // The read-only boundary is structural. If someone adds decrypt=true to see values,
  // this is the test that names the line they crossed.
  const api = fakeApi({ project: PROJECT, envs: VARS });
  await check("/repo", "production", ENV, { token: "t", fetchImpl: api.fetchImpl });
  assert.ok(api.urls.length >= 2, "both endpoints were read");
  for (const url of api.urls) assert.doesNotMatch(url, /decrypt/);
});

test("a region mismatch is drift carrying the set_deploy_target hint", async () => {
  const api = fakeApi({ project: { ...PROJECT, serverlessFunctionRegion: "iad1" }, envs: VARS });
  const o = await check("/repo", "production", ENV, { token: "t", fetchImpl: api.fetchImpl });
  const region = o.drift.find((d) => d.field === "vercel region");
  assert.ok(region);
  assert.equal(region.actual, "iad1");
  assert.match(region.hint, /set_deploy_target/);
});

test("a missing POSTURE_READ_TOKEN carries the pipe-appends-CR hint", async () => {
  const api = fakeApi({ project: PROJECT, envs: VARS.filter((v) => v.key !== "POSTURE_READ_TOKEN") });
  const o = await check("/repo", "production", ENV, { token: "t", fetchImpl: api.fetchImpl });
  const missing = o.drift.find((d) => d.field === "env POSTURE_READ_TOKEN");
  assert.ok(missing);
  assert.match(missing.hint, /FILE, not a shell pipe/);
});

test("a neverPublic name behind the NEXT_PUBLIC_ prefix is a leak by definition", async () => {
  const api = fakeApi({
    project: PROJECT,
    envs: [...VARS, { key: "NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY", target: ["production"], type: "plain" }],
  });
  const o = await check("/repo", "production", ENV, { token: "t", fetchImpl: api.fetchImpl });
  const leak = o.drift.find((d) => d.field === "env SUPABASE_SERVICE_ROLE_KEY");
  assert.ok(leak);
  assert.match(leak.hint, /Rotate the secret/);
});

test("an API error is skipped with the status, never passed", async () => {
  const fetchImpl = async () => ({ ok: false, status: 403, text: async () => "forbidden", json: async () => ({}) });
  const o = await check("/repo", "production", ENV, { token: "t", fetchImpl });
  assert.equal(o.skipped.length, 1);
  assert.match(o.skipped[0].reason, /403/);
});
