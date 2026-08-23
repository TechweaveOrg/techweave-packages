// Negative tests for the platform-telemetry guard.
//
// This check's own history records three bugs that each made it silently pass, and all
// three are the same species: something that made the checker see less than it thought.
// Each gets a test here, because they are the ones a rewrite would reintroduce.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { normalise } from "../src/config.mjs";
import { run, NAME, withoutComments } from "../src/checks/platform-guard.mjs";

const MIGRATION = `
create table hub.job_day (id uuid primary key, ran_on date, n bigint);
create table hub.rollup_day (id uuid primary key, ran_on date);
create table hub.products (id uuid primary key, tenant_id uuid not null);

-- Named for a VERB, not a telemetry prefix — but its body touches job_day, so it is
-- telemetry. A prefix rule misses this, and one such function was a DELETE.
create or replace function hub.prune_old_runs(p_before date)
returns void as $$
  delete from hub.job_day where ran_on < p_before;
$$ language sql;

-- Touches nothing telemetric; must NOT be protected.
create or replace function hub.count_products(p_tenant uuid)
returns bigint as $$
  select count(*) from hub.products where tenant_id = p_tenant;
$$ language sql;
`;

function fixture({ files, config = {}, migration = MIGRATION }) {
  const root = mkdtempSync(join(tmpdir(), "tw-platform-"));
  mkdirSync(join(root, "supabase", "migrations"), { recursive: true });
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
      platform: {
        telemetryPrefixes: ["job_", "rollup_"],
        ...(config.platform ?? {}),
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

test("flags a telemetry read with no guard", async () => {
  const res = await check(fixture({ files: { "a.ts": `db.from("job_day").select("*");` } }));
  assert.equal(res.name, NAME);
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].kind, "unguarded-telemetry-read");
  assert.match(res.violations[0].subject, /job_day/);
});

test("accepts a reader that calls the guard", async () => {
  const res = await check(
    fixture({ files: { "a.ts": `await requireSuperadmin();\ndb.from("job_day").select("*");` } }),
  );
  assert.deepEqual(res.violations, []);
});

test("the guard named only in a COMMENT does not count", async () => {
  // The regression: the first version tested for the bare identifier and passed a
  // file whose only mention was a comment saying the guard existed elsewhere.
  const res = await check(
    fixture({
      files: {
        "a.ts": [
          `// The caller has already run requireSuperadmin() for this page.`,
          `db.from("job_day").select("*");`,
        ].join("\n"),
      },
    }),
  );
  assert.equal(res.violations.length, 1, "a comment is not a call");
});

test("a line comment containing a slash-star must not swallow the guard call", async () => {
  // The regression, and the reason withoutComments strips LINE comments first:
  // stripping block comments first let prose mentioning `app/api/cron/*` open a
  // block comment that swallowed every line down to the next doc comment — eating
  // the very guard call this check exists to find.
  const source = [
    `// a route under app/api/cron/* is session-exempt, so guard here`,
    `await requireSuperadmin();`,
    `db.from("job_day").select("*");`,
  ].join("\n");
  assert.match(
    withoutComments(source),
    /requireSuperadmin\(/,
    "the guard call must survive comment stripping",
  );
  const res = await check(fixture({ files: { "a.ts": source } }));
  assert.deepEqual(res.violations, [], "and the check must therefore pass it");
});

test("a table named only in a comment is not a read", async () => {
  const res = await check(
    fixture({ files: { "a.ts": `// job_day holds the daily grain\nconst x = 1;` } }),
  );
  assert.deepEqual(res.violations, []);
});

test("a function is telemetry by its BODY, not its name", async () => {
  // hub.prune_old_runs has no telemetry prefix but deletes from job_day.
  const res = await check(fixture({ files: { "a.ts": `db.rpc("prune_old_runs", { p_before: d });` } }));
  assert.equal(res.violations.length, 1, "derived from what the function touches");
  assert.match(res.violations[0].subject, /prune_old_runs/);
});

test("a function touching no telemetry is not protected", async () => {
  const res = await check(fixture({ files: { "a.ts": `db.rpc("count_products", { p_tenant: t });` } }));
  assert.deepEqual(res.violations, []);
});

test("EVERY file is checked, not just the first", async () => {
  // The regression: the protected names were passed as the Map's ITERATOR, which is
  // consumed by the first file it is used on. Every later file then matched nothing
  // and the check reported a clean pass. Caught by asking why "0 readers" was not 1.
  const res = await check(
    fixture({
      files: {
        "a.ts": `db.from("job_day").select("*");`,
        "b.ts": `db.from("rollup_day").select("*");`,
        "c.ts": `db.from("job_day").select("id");`,
      },
    }),
  );
  assert.equal(res.violations.length, 3, "an iterator would have matched only the first file");
});

test("a background reader is exempt, with its authentication recorded", async () => {
  const res = await check(
    fixture({
      files: { "cron.ts": `db.from("job_day").select("*");` },
      config: {
        platform: {
          telemetryPrefixes: ["job_", "rollup_"],
          backgroundReaders: {
            "lib/cron.ts": "the retention cron — verifies its own signing key, no session to guard",
          },
        },
      },
    }),
  );
  assert.deepEqual(res.violations, []);
  assert.equal(res.notes.length, 1);
  assert.match(res.notes[0], /signing key/, "the recorded reason is surfaced");
});

test("an empty protected set is CANNOT_CHECK, not a pass", async () => {
  // The derivation broke, or the prefixes are wrong. Either way the schema is not
  // known to be clean, and a check that cannot fail has told you nothing.
  const res = await check(
    fixture({
      files: { "a.ts": `db.from("job_day").select("*");` },
      config: { platform: { telemetryPrefixes: ["nothing_matches_"] } },
    }),
  );
  assert.ok(res.cannotCheck);
  assert.match(res.cannotCheck, /derivation is broken/);
});

test("reports CANNOT_CHECK when the migrations cannot be read", async () => {
  const fx = fixture({ files: { "a.ts": `` } });
  fx.cfg = normalise({
    searchDirs: ["lib"],
    migrationsDir: "nope/migrations",
    platform: { telemetryPrefixes: ["job_"] },
  });
  const res = await check(fx);
  assert.ok(res.cannotCheck);
  assert.match(res.cannotCheck, /nope\/migrations/);
});
