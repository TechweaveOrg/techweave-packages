// Negative tests for the tenancy gate.
//
// WHY THESE EXIST RATHER THAN JUST THE EQUIVALENCE RUN. Running the extracted gate
// against TechweaveToolkit reproduced the original exactly — 1437 sites, 39
// exemptions, clean. That proves the two agree on a tree with no violations in it.
// It proves nothing about whether either can still FAIL. A check that cannot fail has
// told you nothing, so each shape the gate is supposed to refuse gets a fixture that
// it must refuse, and each shape it should allow gets one it must allow.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalise } from "../src/config.mjs";
import { run, NAME } from "../src/checks/tenant-scoping.mjs";

/** Build a throwaway repo: one migration, one source file. */
function fixture({ migration, source, config = {} }) {
  const root = mkdtempSync(join(tmpdir(), "tw-gates-"));
  mkdirSync(join(root, "supabase", "migrations"), { recursive: true });
  mkdirSync(join(root, "lib"), { recursive: true });
  writeFileSync(join(root, "supabase/migrations/20260101000000_init.sql"), migration);
  writeFileSync(join(root, "lib/data.ts"), source);
  return {
    root,
    cfg: normalise({ searchDirs: ["lib"], ...config }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const MIGRATION = `
create table core.widgets (
  id uuid primary key,
  tenant_id uuid not null,
  name text
);
create table core.regions (
  id uuid primary key,
  code text
);
`;

async function check(fx) {
  try {
    return await run(fx.root, fx.cfg);
  } finally {
    fx.cleanup();
  }
}

test("refuses a select with no tenant predicate", async () => {
  const res = await check(
    fixture({
      migration: MIGRATION,
      source: `const rows = await db.from("widgets").select("*");`,
    }),
  );
  assert.equal(res.name, NAME);
  assert.equal(res.violations.length, 1, "the unscoped select must be reported");
  assert.equal(res.violations[0].kind, "select");
  assert.equal(res.violations[0].subject, "widgets");
});

test("allows a select that carries its tenant", async () => {
  const res = await check(
    fixture({
      migration: MIGRATION,
      source: `const rows = await db.from("widgets").select("*").eq("tenant_id", t);`,
    }),
  );
  assert.deepEqual(res.violations, []);
  assert.equal(res.checked, 1, "it must actually have looked at the query");
});

test("ranks a delete above a select, so triage order is severity order", async () => {
  const res = await check(
    fixture({
      migration: MIGRATION,
      source: [
        `await db.from("widgets").select("*");`,
        `await db.from("widgets").delete();`,
      ].join("\n"),
    }),
  );
  assert.equal(res.violations.length, 2);
  assert.equal(res.violations[0].kind, "delete", "the destructive one comes first");
  assert.equal(res.violations[1].kind, "select");
});

test("honours an explicit exemption marker, and counts it", async () => {
  const res = await check(
    fixture({
      migration: MIGRATION,
      source: [
        `// tenant-scoping-exempt: platform admin read, deliberately cross-tenant`,
        `const rows = await db.from("widgets").select("*");`,
      ].join("\n"),
    }),
  );
  assert.deepEqual(res.violations, []);
  assert.equal(res.exempted, 1);
});

test("accepts an insert whose payload names the tenant column", async () => {
  const res = await check(
    fixture({
      migration: MIGRATION,
      source: `await db.from("widgets").insert({ tenant_id: t, name: "x" });`,
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("refuses an insert with no tenant column anywhere in scope", async () => {
  const res = await check(
    fixture({
      migration: MIGRATION,
      source: `await db.from("widgets").insert({ name: "x" });`,
    }),
  );
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].kind, "write-without-tenant");
});

test("follows an insert payload built in a variable elsewhere in the file", async () => {
  // The regression this covers: a 4000-character look-back missed the payload in
  // four of five real cases and reported them as advisory, which let a real one hide.
  const res = await check(
    fixture({
      migration: MIGRATION,
      source: [
        `const rows = items.map((i) => ({ tenant_id: t, name: i.name }));`,
        `// ${"filler. ".repeat(40)}`,
        `await db.from("widgets").insert(rows);`,
      ].join("\n"),
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("a semicolon inside an insert payload does not truncate the statement", async () => {
  // The regression: cutting the statement at the first `;` reported a payload that
  // plainly sets tenant_id as missing it.
  const res = await check(
    fixture({
      migration: MIGRATION,
      source:
        `await db.from("widgets").insert(list.map((l) => { const n = l.n; return { tenant_id: t, name: n }; }));`,
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("a tenantless table needs no predicate", async () => {
  const res = await check(
    fixture({
      migration: MIGRATION,
      source: `const all = await db.from("regions").select("*");`,
      config: { tenancy: { tenantless: { regions: "reference data; no tenant dimension exists" } } },
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("FAILS THE BUILD on a stale exemption — the anti-drift mechanism", async () => {
  // `widgets` has tenant_id in the migration, so exempting it would silently switch
  // off checking for every query on it. This is the single most important behaviour
  // in the package: it is what stops the allowlist rotting in the dangerous
  // direction.
  const res = await check(
    fixture({
      migration: MIGRATION,
      source: `await db.from("widgets").select("*");`,
      config: { tenancy: { tenantless: { widgets: "claimed to have no tenant column" } } },
    }),
  );
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].kind, "stale exemption");
  assert.match(res.violations[0].hint, /widgets/);
  assert.match(res.violations[0].hint, /claimed to have no tenant column/,
    "the recorded reason is printed, which is why reasons are required");
});

test("refuses an rpc called with no tenant argument", async () => {
  const res = await check(
    fixture({
      migration: MIGRATION,
      source: `await db.rpc("widgets_by_status", { p_status: "open" });`,
    }),
  );
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].kind, "rpc-without-tenant-arg");
  assert.equal(res.violations[0].subject, "widgets_by_status");
});

test("accepts an rpc that passes a tenant argument", async () => {
  const res = await check(
    fixture({
      migration: MIGRATION,
      source: `await db.rpc("widgets_by_status", { p_tenant: t, p_status: "open" });`,
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("reports CANNOT_CHECK, not a pass, when the search root is missing", async () => {
  // The regression this covers: a try/catch that returned the accumulator produced
  // zero files, zero violations and a green build after a directory was renamed.
  const fx = fixture({ migration: MIGRATION, source: `` });
  fx.cfg = normalise({ searchDirs: ["does-not-exist"] });
  const res = await check(fx);
  assert.ok(res.cannotCheck, "a tree it could not read must not report clean");
  assert.match(res.cannotCheck, /does-not-exist/);
});

test("reports CANNOT_CHECK when the migrations cannot be read", async () => {
  const fx = fixture({ migration: MIGRATION, source: `` });
  fx.cfg = normalise({ searchDirs: ["lib"], migrationsDir: "nope/migrations" });
  const res = await check(fx);
  assert.ok(res.cannotCheck);
  assert.match(res.cannotCheck, /nope\/migrations/);
});

// ---- tables named by an expression (0.3.0) -------------------------------------------------------
// Until 0.3.0 a `.from(<expression>)` was not a site at all: removing its predicate left the gate
// green and its count unchanged. Each shape below is one the gate must now judge.

const tenancyOf = async (source, config) => check(fixture({ migration: MIGRATION, source, config }));

test("a constant naming a tenant table is resolved, and refused without its predicate", async () => {
  const res = await tenancyOf(`const TABLE = "widgets";\nconst rows = await db.from(TABLE).select("*");`);
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].subject, "widgets", "the constant is resolved to the table it names");
});

test("a constant naming a tenantless table passes, as the literal would", async () => {
  const res = await tenancyOf(`const TABLE = "regions";\nconst rows = await db.from(TABLE).select("*");`, {
    tenancy: { tenantless: { regions: "reference data shared by every tenant" } },
  });
  assert.deepEqual(res.violations, []);
});

test("a lookup into an object of tables is resolved to all of them", async () => {
  const src = (pred) =>
    `const TABLE = { a: "widgets", b: "gadgets" };\nconst rows = await db.from(TABLE[kind]).select("*")${pred};`;
  const bare = await tenancyOf(src(""));
  assert.equal(bare.violations.length, 1);
  assert.equal(bare.violations[0].subject, "widgets | gadgets");
  const scoped = await tenancyOf(src(`.eq("tenant_id", t)`));
  assert.deepEqual(scoped.violations, []);
  assert.equal(scoped.checked, 1, "the lookup must be a checked site, not skipped");
});

test("a ternary of two literal tables is refused without its predicate", async () => {
  const res = await tenancyOf(`const rows = await db.from(isA ? "widgets" : "gadgets").select("*");`);
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].subject, "widgets | gadgets");
});

test("a table the gate cannot resolve is judged as tenant data", async () => {
  const bare = await tenancyOf(`export async function read(db, table) {\n  return db.from(table).delete().eq("id", id);\n}`);
  assert.equal(bare.violations.length, 1);
  assert.equal(bare.violations[0].kind, "delete");
  assert.equal(bare.violations[0].subject, "table");
  assert.match(bare.violations[0].hint, /cannot resolve/);

  const scoped = await tenancyOf(`export async function read(db, table) {\n  return db.from(table).delete().eq("tenant_id", t).eq("id", id);\n}`);
  assert.deepEqual(scoped.violations, []);

  const exempt = await tenancyOf(
    `export async function read(db, row) {\n  // tenant-scoping-exempt: reads one platform table the row names\n  return db.from(row.table).select("*");\n}`,
  );
  assert.deepEqual(exempt.violations, []);
  assert.equal(exempt.exempted, 1);
});

test("a write through an expression passes when its row carries the tenant", async () => {
  const res = await tenancyOf(`await db.from(table).insert({ tenant_id: t, name: n });`);
  assert.deepEqual(res.violations, []);
  assert.equal(res.checked, 1);
});

test("conversions and storage buckets are not queries", async () => {
  const res = await tenancyOf(
    [
      `const a = Array.from(items);`,
      `const b = [...Array.from({ length: n }, () => null)];`,
      `const c = Buffer.from(text, "utf8");`,
      `const d = admin.storage.from(bucket);`,
      `const e = storage.from(BUCKET).list(folder);`,
      `// a comment mentioning db.from(table) is not a query`,
    ].join("\n"),
  );
  assert.deepEqual(res.violations, []);
  assert.equal(res.checked, 0, "none of these is a site");
});

test("a chain inside a wrapper ends at its own bracket, not at a later statement's predicate", async () => {
  // The paren-depth escape: the scan used to run past the wrapper's close and borrow the next
  // statement's tenant predicate, so this unscoped read passed.
  const res = await tenancyOf(
    `const rows = await selectAll(() => db.from("widgets").select("*"));\nconst more = await db.from("widgets").select("*").eq("tenant_id", t);`,
  );
  assert.equal(res.violations.length, 1, "the wrapped read must be refused on its own merits");
  assert.equal(res.violations[0].line, 1);
});

test("an exemption reason longer than five lines above the query is still read", async () => {
  const comment = Array.from({ length: 8 }, (_, i) => `// line ${i} of why`).join("\n");
  const res = await tenancyOf(
    `// tenant-scoping-exempt: a platform-wide count with no rows returned\n${comment}\nconst n = await db\n  .schema("core")\n  .from("widgets")\n  .select("id", { count: "exact", head: true });`,
  );
  assert.deepEqual(res.violations, []);
  assert.equal(res.exempted, 1);
});
