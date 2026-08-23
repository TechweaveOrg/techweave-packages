import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { normalise } from "../src/config.mjs";
import { run, NAME, emitBaseline } from "../src/checks/design-tokens.mjs";

function fixture({ files, config = {} }) {
  const root = mkdtempSync(join(tmpdir(), "tw-design-"));
  for (const [name, body] of Object.entries(files)) {
    const path = join(root, "app", name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  mkdirSync(join(root, "app"), { recursive: true });
  return {
    root,
    cfg: normalise({ searchDirs: ["app"], design: { ...(config.design ?? {}) } }),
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

test("refuses a raw palette class", async () => {
  const res = await check(fixture({ files: { "a.tsx": `<p className="text-amber-700">hi</p>` } }));
  assert.equal(res.name, NAME);
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].subject, "text-amber-700");
});

test("accepts a design token", async () => {
  const res = await check(
    fixture({ files: { "a.tsx": `<p className="text-warning-fg bg-warning-bg">hi</p>` } }),
  );
  assert.deepEqual(res.violations, [], "a token is not a palette class");
});

test("a token whose name contains a family word is not a palette class", async () => {
  // The leading-boundary case: `text-warning-bg` must not match, and neither should a
  // suffixed identifier. This is what the boundary in the pattern is for.
  const res = await check(
    fixture({ files: { "a.tsx": `const x = "border-border"; const y = "text-muted-foreground";` } }),
  );
  assert.deepEqual(res.violations, []);
});

test("greys count — a tinted-neutral brand makes slate as wrong as amber", async () => {
  const res = await check(fixture({ files: { "a.tsx": `<div className="bg-slate-100" />` } }));
  assert.equal(res.violations.length, 1);
});

test("a variant prefix and an opacity suffix are still a palette class", async () => {
  const res = await check(
    fixture({ files: { "a.tsx": `<div className="dark:bg-emerald-500/20" />` } }),
  );
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].subject, "dark:bg-emerald-500/20");
});

test("an arbitrary hex class is the same drift with the serial numbers filed off", async () => {
  const res = await check(fixture({ files: { "a.tsx": `<div className="bg-[#E7F2EA]" />` } }));
  assert.equal(res.violations.length, 1);
  assert.match(res.violations[0].subject, /#E7F2EA/);
});

test("a comment discussing a colour is documentation, not a rendered class", async () => {
  const res = await check(
    fixture({ files: { "a.tsx": `// was text-amber-700 before the tokens existed\nconst x = 1;` } }),
  );
  assert.deepEqual(res.violations, []);
});

test("the ratchet absorbs known debt and refuses a new one", async () => {
  const files = { "a.tsx": `<p className="text-amber-700 bg-slate-50">hi</p>` };
  const atBaseline = await check(
    fixture({ files, config: { design: { baseline: { "app/a.tsx": 2 } } } }),
  );
  assert.deepEqual(atBaseline.violations, []);
  assert.equal(atBaseline.debt, 2);

  const above = await check(
    fixture({ files, config: { design: { baseline: { "app/a.tsx": 1 } } } }),
  );
  assert.equal(above.violations.length, 1, "the second colour is new and must fail");
});

test("the ratchet reports a baseline that can drop", async () => {
  const res = await check(
    fixture({ files: { "a.tsx": `const x = 1;` }, config: { design: { baseline: { "app/a.tsx": 4 } } } }),
  );
  assert.deepEqual(res.violations, []);
  assert.deepEqual(res.improved, [{ kind: "raw-colour", path: "app/a.tsx", now: 0, allowed: 4 }]);
});

test("emitBaseline regenerates counts, so lowering the ratchet is not hand-counting", async () => {
  const fx = fixture({
    files: { "a.tsx": `"text-amber-700" "bg-slate-50"`, "b.tsx": `"text-rose-600"` },
  });
  try {
    const rows = emitBaseline(fx.root, fx.cfg);
    assert.deepEqual(rows, [
      ["app/a.tsx", 2],
      ["app/b.tsx", 1],
    ]);
  } finally {
    fx.cleanup();
  }
});

test("reports CANNOT_CHECK when a search root is missing, not a clean pass", async () => {
  const fx = fixture({ files: { "a.tsx": `` } });
  fx.cfg = normalise({ searchDirs: ["nowhere"] });
  const res = await check(fx);
  assert.ok(res.cannotCheck, "a renamed search root once read as a pass");
});
