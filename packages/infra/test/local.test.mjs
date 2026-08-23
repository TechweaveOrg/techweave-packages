import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalise } from "../src/config.mjs";
import { check } from "../src/sources/local.mjs";

const TOML = `
[api]
schemas = ["public", "core", "hub"]
max_rows = 1000
[auth]
site_url = "https://app.example.com"
`;

function fixture(toml, envRaw) {
  const root = mkdtempSync(join(tmpdir(), "tw-infra-"));
  mkdirSync(join(root, "supabase"), { recursive: true });
  writeFileSync(join(root, "supabase/config.toml"), toml);
  const env = normalise({ environments: { production: envRaw } }).environments.production;
  return { root, env, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function run(toml, envRaw) {
  const fx = fixture(toml, envRaw);
  try {
    return await check(fx.root, "production", fx.env);
  } finally {
    fx.cleanup();
  }
}

test("matching facts check clean", async () => {
  const o = await run(TOML, {
    url: "https://app.example.com",
    supabase: { maxRows: 1000, schemas: ["public", "core", "hub"] },
  });
  assert.deepEqual(o.drift, []);
  assert.deepEqual(o.skipped, []);
  assert.deepEqual(o.checked.sort(), ["max_rows", "schemas", "site_url"]);
});

test("a max_rows mismatch is drift — the gates judge against the FILE", async () => {
  const o = await run(TOML, { supabase: { maxRows: 500 } });
  assert.equal(o.drift.length, 1);
  assert.equal(o.drift[0].actual, 1000);
});

test("a missing schema is drift with the config-push hint", async () => {
  const o = await run(TOML, { supabase: { schemas: ["public", "core", "hub", "mod_new"] } });
  assert.equal(o.drift.length, 1);
  assert.match(o.drift[0].hint, /config/);
});

test("THE CLONE TRAP: site_url defaults to the environment's own url", async () => {
  // Nobody declared siteUrl — the environment's origin is the reference, so a config
  // authenticating a dev clone against production is caught without anyone thinking
  // to ask for it.
  const o = await run(TOML, { url: "https://dev.example.com", supabase: {} });
  assert.equal(o.drift.length, 1);
  assert.match(o.drift[0].field, /site_url/);
  assert.equal(o.drift[0].actual, "https://app.example.com");
  assert.match(o.drift[0].hint, /clone trap/);
});

test("an unreadable config is skipped, never passed", async () => {
  const fx = fixture(TOML, { supabase: { config: "supabase/nope.toml", maxRows: 1000 } });
  try {
    const o = await check(fx.root, "production", fx.env);
    assert.equal(o.skipped.length, 1);
    assert.deepEqual(o.drift, []);
  } finally {
    fx.cleanup();
  }
});

test("a fact the file does not carry is skipped by name", async () => {
  const o = await run(`[api]\nmax_rows = 1000\n`, {
    supabase: { maxRows: 1000, schemas: ["public"] },
  });
  assert.equal(o.skipped.length, 1);
  assert.match(o.skipped[0].field, /schemas/);
});

test("nothing declared, nothing compared — the source is absent, not passing", async () => {
  const fx = fixture(TOML, { url: "https://app.example.com" });
  try {
    assert.equal(await check(fx.root, "production", fx.env), null);
  } finally {
    fx.cleanup();
  }
});
