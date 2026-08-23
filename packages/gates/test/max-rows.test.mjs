// Negative tests for the row-ceiling gate.
//
// The equivalence run against TechweaveToolkit at 101572c reproduced the original
// exactly — 543 files, 29 baselined, 0/18/10/1 by shape. That proves the two agree on
// a tree whose findings are all already known. It proves nothing about whether either
// can still catch a NEW one, which is the gate's entire job.
//
// So: every one of the seven shapes gets a fixture it must flag, every "already
// bounded" escape gets one it must not, and the three regressions that were once
// silent misses (numeric separators, comment lines, digits in column names) get their
// own cases.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { normalise } from "../src/config.mjs";
import { run, NAME } from "../src/checks/max-rows.mjs";

const MIGRATION = `
create table hub.products (id uuid primary key, tenant_id uuid not null, sku text);
create table core.tenants (id uuid primary key, name text);

-- Set-returning AND array-taking: its size is the caller's input.
create or replace function hub.products_by_sku(p_tenant uuid, p_skus text[])
returns table (sku text, id uuid) as $$
  select sku, id from hub.products where sku = any(p_skus);
$$ language sql;

-- Grouped over four dimensions with no LIMIT: the group count is a product.
create or replace function core.activity_summary(p_tenant uuid)
returns table (tenant_id uuid, user_id uuid, action text, feature text, n bigint) as $$
  select tenant_id, user_id, action, feature, count(*)
  from core.activity group by tenant_id, user_id, action, feature
  order by count(*) desc;
$$ language sql;

-- Single grouping key over a vocabulary: safe, must NOT be flagged.
create or replace function hub.products_by_status(p_tenant uuid)
returns table (status text, n bigint) as $$
  select status, count(*) from hub.products group by status;
$$ language sql;
`;

function fixture({ files, config = {}, toml = "[api]\nmax_rows = 1000\n", migration = MIGRATION }) {
  const root = mkdtempSync(join(tmpdir(), "tw-maxrows-"));
  mkdirSync(join(root, "supabase", "migrations"), { recursive: true });
  writeFileSync(join(root, "supabase/config.toml"), toml);
  writeFileSync(join(root, "supabase/migrations/20260101000000_init.sql"), migration);
  for (const [name, body] of Object.entries(files)) {
    const path = join(root, "lib", name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  mkdirSync(join(root, "lib"), { recursive: true });
  return {
    root,
    cfg: normalise({
      searchDirs: ["lib"],
      ...config,
      maxRows: {
        largeTables: ["products"],
        platformTables: ["tenants"],
        ...(config.maxRows ?? {}),
      },
    }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

async function check(fx) {
  try {
    return await run(fx.root, fx.cfg);
  } finally {
    fx.cleanup();
  }
}

const kinds = (res) => res.violations.map((v) => v.kind).sort();

test("shape over: a limit above the ceiling", async () => {
  const res = await check(fixture({ files: { "a.ts": `db.from("products").select("*").limit(5000);` } }));
  assert.equal(res.name, NAME);
  assert.ok(res.violations.some((v) => v.kind === "over"), "an oversized limit must be flagged");
});

test("shape over: a numeric separator is part of the number", async () => {
  // The regression: `\\d+` matched "50" in `.limit(50_000)` and then failed on the
  // underscore, so the gate saw nothing at all. One such call was live for weeks.
  const res = await check(fixture({ files: { "a.ts": `db.from("products").select("*").limit(50_000);` } }));
  const over = res.violations.find((v) => v.kind === "over");
  assert.ok(over, "50_000 must be read as fifty thousand");
  assert.match(over.detail, /50000/);
});

test("shape at: a limit exactly on the ceiling", async () => {
  const res = await check(fixture({ files: { "a.ts": `db.from("products").select("*").limit(1000);` } }));
  assert.ok(res.violations.some((v) => v.kind === "at"));
});

test("shape at: a literal range spanning the ceiling", async () => {
  const res = await check(fixture({ files: { "a.ts": `db.from("products").select("*").order("id").range(0, 999);` } }));
  assert.ok(res.violations.some((v) => v.kind === "at"), "a 1000-row span is at the ceiling");
});

test("a comment mentioning a limit is not a read", async () => {
  const res = await check(fixture({ files: { "a.ts": `// we used to call .limit(5000) here\nconst x = 1;` } }));
  assert.deepEqual(res.violations, []);
});

test("shape unbounded: a large table read with no bound", async () => {
  const res = await check(fixture({ files: { "a.ts": `db.from("products").select("*").eq("tenant_id", t);` } }));
  assert.deepEqual(kinds(res), ["unbounded"]);
});

test("a bounding filter on something specific is left alone", async () => {
  const res = await check(fixture({ files: { "a.ts": `db.from("products").select("*").eq("id", id);` } }));
  assert.deepEqual(res.violations, []);
});

test("a filter column containing digits is still read as a column", async () => {
  // The regression: `[a-z_.]+` extracted nothing from
  // `.in("cin7_transfer_external_id", …)`, so a correctly id-bounded read was
  // flagged as unfiltered.
  const res = await check(
    fixture({ files: { "a.ts": `db.from("products").select("*").in("cin7_transfer_external_id", ids);` } }),
  );
  assert.deepEqual(res.violations, [], "a digit-bearing column name must count as bounding");
});

test("a read inside selectAll is paged by the helper", async () => {
  const res = await check(
    fixture({ files: { "a.ts": `const rows = await selectAll((q) => q.from("products").select("*").eq("tenant_id", t));` } }),
  );
  assert.deepEqual(res.violations, []);
});

test("a chain bounded in a later statement through its variable", async () => {
  const res = await check(
    fixture({
      files: {
        "a.ts": [
          `let q = db.from("products").select("*").eq("tenant_id", t);`,
          `if (filter) q = q.eq("status", filter);`,
          `const rows = await q.range(from, from + 99);`,
        ].join("\n"),
      },
    }),
  );
  assert.deepEqual(res.violations, [], "the bound arrives later, and must be followed");
});

test("shape unordered: range paging with no order", async () => {
  const res = await check(
    fixture({ files: { "a.ts": `db.from("products").select("*").eq("tenant_id", t).range(0, 99);` } }),
  );
  assert.deepEqual(kinds(res), ["unordered"]);
});

test("shape platform: a platform table read across every tenant", async () => {
  const res = await check(fixture({ files: { "a.ts": `db.from("tenants").select("*");` } }));
  assert.deepEqual(kinds(res), ["platform"]);
});

test("a platform table scoped to one tenant is bounded in practice", async () => {
  const res = await check(fixture({ files: { "a.ts": `db.from("tenants").select("*").eq("tenant_id", t);` } }));
  assert.deepEqual(res.violations, []);
});

test("shape rpc: an array-taking set-returning function, not chunked", async () => {
  const res = await check(fixture({ files: { "a.ts": `db.rpc("products_by_sku", { p_tenant: t, p_skus: skus });` } }));
  const rpc = res.violations.find((v) => v.kind === "rpc");
  assert.ok(rpc, "derived from the migration, not from a list");
  assert.match(rpc.detail, /products_by_sku/);
});

test("a chunked call to the same function is fine", async () => {
  const res = await check(
    fixture({
      files: {
        "a.ts": [
          `for (const part of chunk(skus, 200)) {`,
          `  await db.rpc("products_by_sku", { p_tenant: t, p_skus: part });`,
          `}`,
        ].join("\n"),
      },
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("a function on the pagedRpcs allowlist is exempt", async () => {
  const res = await check(
    fixture({
      files: { "a.ts": `db.rpc("products_by_sku", { p_tenant: t, p_skus: skus });` },
      config: {
        maxRows: {
          largeTables: ["products"],
          platformTables: ["tenants"],
          pagedRpcs: { products_by_sku: "self-limits to p_limit and the caller keysets on id" },
        },
      },
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("shape grouped: a group-multiplying aggregate, and NOT a single-key one", async () => {
  const res = await check(
    fixture({
      files: {
        "a.ts": [
          `db.rpc("activity_summary", { p_tenant: t });`,
          `db.rpc("products_by_status", { p_tenant: t });`,
        ].join("\n"),
      },
    }),
  );
  const grouped = res.violations.filter((v) => v.kind === "grouped");
  assert.equal(grouped.length, 1, "four dimensions yes; one vocabulary key no");
  assert.match(grouped[0].detail, /activity_summary/);
});

test("a ratchet absorbs a finding at baseline and refuses one above it", async () => {
  const files = {
    "a.ts": [
      `db.from("products").select("*").eq("tenant_id", t);`,
      `db.from("products").select("id").eq("tenant_id", t);`,
    ].join("\n"),
  };
  const atBaseline = await check(
    fixture({
      files,
      config: {
        maxRows: {
          largeTables: ["products"],
          platformTables: ["tenants"],
          baselines: { unbounded: { "lib/a.ts": 2 } },
        },
      },
    }),
  );
  assert.deepEqual(atBaseline.violations, [], "two known, two found");
  assert.equal(atBaseline.debt, 2);

  const aboveBaseline = await check(
    fixture({
      files,
      config: {
        maxRows: {
          largeTables: ["products"],
          platformTables: ["tenants"],
          baselines: { unbounded: { "lib/a.ts": 1 } },
        },
      },
    }),
  );
  assert.equal(aboveBaseline.violations.length, 1, "the second one is new and must fail");
});

test("a ratchet reports when a baseline can drop", async () => {
  const res = await check(
    fixture({
      files: { "a.ts": `const x = 1;` },
      config: {
        maxRows: {
          largeTables: ["products"],
          platformTables: ["tenants"],
          baselines: { unbounded: { "lib/a.ts": 3 } },
        },
      },
    }),
  );
  assert.deepEqual(res.violations, []);
  assert.equal(res.improved.length, 1, "a ratchet nobody lowers is a waiver with extra steps");
  assert.deepEqual(res.improved[0], { kind: "unbounded", path: "lib/a.ts", now: 0, allowed: 3 });
});

test("reports CANNOT_CHECK when max_rows is absent, not a clean run", async () => {
  const res = await check(fixture({ files: { "a.ts": `` }, toml: "[api]\nenabled = true\n" }));
  assert.ok(res.cannotCheck, "a gate that does not know the ceiling cannot judge a read");
  assert.match(res.cannotCheck, /max_rows/);
});

test("reports CANNOT_CHECK when the config file is missing entirely", async () => {
  const fx = fixture({ files: { "a.ts": `` } });
  rmSync(join(fx.root, "supabase/config.toml"));
  const res = await check(fx);
  assert.ok(res.cannotCheck);
});

test("a repo's own paging helper name exempts reads inside it", async () => {
  // The second adopter had fetchAll/pageAll documented in its conventions long
  // before this package existed. A hardcoded "selectAll" flagged every correctly
  // paged read — a rule that cries wolf on correct code is a rule people route
  // around, so the names are config.
  const res = await check(
    fixture({
      files: { "a.ts": `const rows = await fetchAll((q) => q.from("products").select("*").eq("tenant_id", t));` },
      config: {
        maxRows: { largeTables: ["products"], platformTables: ["tenants"], pagedHelpers: ["fetchAll", "pageAll"] },
      },
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("a declared ceiling with a reason substitutes for a missing config file", async () => {
  const fx = fixture({ files: { "a.ts": `db.from("products").select("*").eq("tenant_id", t).limit(5000);` } });
  rmSync(join(fx.root, "supabase/config.toml"));
  fx.cfg = normalise({
    searchDirs: ["lib"],
    maxRows: {
      largeTables: ["products"],
      ceiling: 1000,
      ceilingReason: "hosted project API settings read in the dashboard on 2026-08-23",
    },
  });
  const res = await check(fx);
  assert.equal(res.cannotCheck, null, "the declared ceiling makes the check runnable");
  assert.ok(res.violations.some((v) => v.kind === "over"), "and it is judged against");
});

test("a declared ceiling that contradicts the config file is a violation, not a preference", async () => {
  const res = await check(
    fixture({
      files: { "a.ts": `` },
      config: {
        maxRows: {
          largeTables: [],
          ceiling: 500,
          ceilingReason: "hosted project API settings read in the dashboard on 2026-08-23",
        },
      },
    }),
  );
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].kind, "ceiling-mismatch");
});

test("a ceiling without evidence is refused at config load", () => {
  assert.throws(
    () => normalise({ searchDirs: ["lib"], maxRows: { ceiling: 1000 } }),
    /claims\s+carry evidence/,
  );
});
