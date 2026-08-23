import { test } from "node:test";
import assert from "node:assert/strict";
import { normalise } from "../src/config.mjs";
import { check } from "../src/sources/live.mjs";

const ENV = normalise({
  environments: { production: { url: "https://app.example.com" } },
}).environments.production;

function fakeSite(routes) {
  return async (url) => {
    const path = new URL(url).pathname;
    const r = routes[path] ?? { status: 404 };
    return {
      status: r.status,
      clone() {
        return { json: async () => r.json ?? Promise.reject(new Error("not json")) };
      },
    };
  };
}

test("a healthy site: version answers with a version, posture refuses anonymous", async () => {
  const o = await check("/r", "production", ENV, {
    fetchImpl: fakeSite({
      "/api/version": { status: 200, json: { version: "1.2.3" } },
      "/api/posture": { status: 401 },
    }),
  });
  assert.deepEqual(o.drift, []);
  assert.ok(o.checked.some((c) => c.includes("1.2.3")));
});

test("a version endpoint answering 401 gets the fail-closed-middleware hint", async () => {
  const o = await check("/r", "production", ENV, {
    fetchImpl: fakeSite({ "/api/version": { status: 401 }, "/api/posture": { status: 401 } }),
  });
  const v = o.drift.find((d) => d.field === "version endpoint");
  assert.ok(v);
  assert.match(v.hint, /session-exempt/);
});

test("a missing posture endpoint is drift, because skipped checks read as clean", async () => {
  const o = await check("/r", "production", ENV, {
    fetchImpl: fakeSite({ "/api/version": { status: 200, json: { version: "1.0.0" } } }),
  });
  const p = o.drift.find((d) => d.field === "posture endpoint");
  assert.ok(p);
  assert.match(p.hint, /SKIPPED, not passed/);
});

test("A PUBLIC POSTURE ENDPOINT IS THE WORSE FAILURE: 200 to an anonymous request", async () => {
  const o = await check("/r", "production", ENV, {
    fetchImpl: fakeSite({
      "/api/version": { status: 200, json: { version: "1.0.0" } },
      "/api/posture": { status: 200, json: { rls: [] } },
    }),
  });
  const p = o.drift.find((d) => d.field === "posture endpoint");
  assert.ok(p);
  assert.match(String(p.actual), /ANONYMOUS/);
});

test("an unreachable host is skipped, never passed", async () => {
  const o = await check("/r", "production", ENV, {
    fetchImpl: async () => {
      throw new Error("ENOTFOUND");
    },
  });
  assert.equal(o.skipped.length, 2);
  assert.deepEqual(o.drift, []);
});

test("no url declared: the source is absent, not passing", async () => {
  const env = normalise({ environments: { production: { supabase: { maxRows: 1 } } } })
    .environments.production;
  assert.equal(await check("/r", "production", env, { fetchImpl: fakeSite({}) }), null);
});
