import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalise } from "../src/config.mjs";
import { run, NAME, statements } from "../src/checks/shared-schema.mjs";

function fixture({ migrations, config = {} }) {
  const root = mkdtempSync(join(tmpdir(), "tw-schema-"));
  mkdirSync(join(root, "supabase", "migrations"), { recursive: true });
  for (const [name, body] of Object.entries(migrations)) {
    writeFileSync(join(root, "supabase/migrations", name), body);
  }
  return {
    root,
    cfg: normalise({ searchDirs: ["."], schema: { ...(config.schema ?? {}) } }),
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

test("refuses a drop on a shared schema", async () => {
  const res = await check(
    fixture({ migrations: { "20260901000000_x.sql": `drop table core.widgets;` } }),
  );
  assert.equal(res.name, NAME);
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].kind, "drop-table");
});

test("the same change on a module schema is contained, and allowed", async () => {
  const res = await check(
    fixture({ migrations: { "20260901000000_x.sql": `drop table mod_thing.widgets;` } }),
  );
  assert.deepEqual(res.violations, []);
});

test("an acknowledgement with substance clears it", async () => {
  const res = await check(
    fixture({
      migrations: {
        "20260901000000_x.sql": [
          `-- shared-schema-change: nothing reads core.widgets; checked all six write paths`,
          `drop table core.widgets;`,
        ].join("\n"),
      },
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("a bare marker with nothing after it does NOT clear it", async () => {
  // The marker is not a bypass — it is the statement that somebody enumerated the
  // consumers, which is the step that was skipped the time this went wrong.
  const res = await check(
    fixture({
      migrations: {
        "20260901000000_x.sql": [`-- shared-schema-change: ok`, `drop table core.widgets;`].join("\n"),
      },
    }),
  );
  assert.equal(res.violations.length, 1, "an acknowledgement has to carry substance");
});

test("ADD COLUMN nullable is the expand half, and safe", async () => {
  const res = await check(
    fixture({
      migrations: { "20260901000000_x.sql": `alter table core.widgets add column note text;` },
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("ADD COLUMN NOT NULL is safe WITH a default and refused without one", async () => {
  const withDefault = await check(
    fixture({
      migrations: {
        "20260901000000_x.sql": `alter table core.widgets add column n int not null default 0;`,
      },
    }),
  );
  assert.deepEqual(withDefault.violations, [], "a default means existing inserts still work");

  const without = await check(
    fixture({
      migrations: { "20260901000000_x.sql": `alter table core.widgets add column n int not null;` },
    }),
  );
  assert.equal(without.violations.length, 1);
  assert.equal(without.violations[0].kind, "add-not-null-no-default");
});

test("SET NOT NULL is refused — callers swallow the error", async () => {
  const res = await check(
    fixture({
      migrations: {
        "20260901000000_x.sql": `alter table core.widgets alter column note set not null;`,
      },
    }),
  );
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].kind, "set-not-null");
});

test("a dollar-quoted body full of semicolons does not fragment into false matches", () => {
  // Splitting naively on `;` turns a function body into fragments, and the fragments
  // match rules the real statement does not.
  const sql = `create function core.f() returns void as $$ begin drop table x; end; $$ language plpgsql;`;
  const parts = statements(sql);
  assert.equal(parts.length, 1, "the body is one statement, not four");
});

test("a line comment mentioning a drop is not a statement", async () => {
  const res = await check(
    fixture({
      migrations: {
        "20260901000000_x.sql": `-- we used to drop table core.widgets here\nselect 1;`,
      },
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("migrations before the baseline are not re-litigated", async () => {
  const res = await check(
    fixture({
      migrations: { "20260101000000_old.sql": `drop table core.widgets;` },
      config: { schema: { baseline: "20260814000000" } },
    }),
  );
  assert.deepEqual(res.violations, []);
  assert.match(res.summary, /before the baseline/);
});

test("reports CANNOT_CHECK when the migrations cannot be read", async () => {
  const fx = fixture({ migrations: {} });
  fx.cfg = normalise({ searchDirs: ["."], migrationsDir: "nope" });
  const res = await check(fx);
  assert.ok(res.cannotCheck);
});
