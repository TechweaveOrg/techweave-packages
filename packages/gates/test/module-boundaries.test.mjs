import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { normalise } from "../src/config.mjs";
import { run, NAME, norm, ownerOf } from "../src/checks/module-boundaries.mjs";

const MODULES = [
  { id: "alpha", label: "Alpha", critical: true, owns: ["app/alpha/", "lib/jobs/alpha.ts"] },
  { id: "beta", label: "Beta", critical: false, owns: ["app/beta/", "lib/beta/"] },
];

function fixture({ files, config = {} }) {
  const root = mkdtempSync(join(tmpdir(), "tw-bounds-"));
  // Both search roots must exist, or walkAll correctly reports could-not-check and
  // the assertions below would be testing that instead of the rule.
  for (const dir of ["app", "lib"]) mkdirSync(join(root, dir), { recursive: true });
  for (const name of Object.keys(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
  }
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(root, name), body);
  }
  return {
    root,
    cfg: normalise({
      searchDirs: ["app", "lib"],
      boundaries: { modules: MODULES, aliases: { "@/": "" }, ...(config.boundaries ?? {}) },
      ...config,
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

test("refuses one module importing another", async () => {
  const res = await check(
    fixture({
      files: {
        "app/alpha/page.tsx": `import { thing } from "@/lib/beta/thing";`,
        "lib/beta/thing.ts": `export const thing = 1;`,
      },
    }),
  );
  assert.equal(res.name, NAME);
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].kind, "cross-module-import");
  assert.match(res.violations[0].subject, /Alpha imports Beta/);
  assert.match(res.violations[0].subject, /CRITICAL MODULE/, "alpha is critical, so say so");
});

test("a module importing platform code is fine", async () => {
  const res = await check(
    fixture({
      files: {
        "app/alpha/page.tsx": `import { fmt } from "@/lib/shared/fmt";`,
        "lib/shared/fmt.ts": `export const fmt = 1;`,
      },
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("refuses platform code importing a module", async () => {
  const res = await check(
    fixture({
      files: {
        "lib/nav.ts": `import { thing } from "@/lib/beta/thing";`,
        "lib/beta/thing.ts": `export const thing = 1;`,
      },
    }),
  );
  assert.equal(res.violations.length, 1);
  assert.equal(res.violations[0].kind, "platform-imports-module");
});

test("a declared mount point may import module code", async () => {
  const res = await check(
    fixture({
      files: {
        "lib/jobs/index.ts": `import "@/lib/jobs/alpha";`,
        "lib/jobs/alpha.ts": `export const j = 1;`,
      },
      config: {
        boundaries: {
          modules: MODULES,
          aliases: { "@/": "" },
          mountPoints: { "lib/jobs/index.ts": "the registration aggregator, it exists to collect modules" },
        },
      },
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("an exemption marker above the import line is honoured", async () => {
  const res = await check(
    fixture({
      files: {
        "app/alpha/page.tsx": [
          `// module-boundary-exempt: the worked exception, with its reason`,
          `import { thing } from "@/lib/beta/thing";`,
        ].join("\n"),
        "lib/beta/thing.ts": `export const thing = 1;`,
      },
    }),
  );
  assert.deepEqual(res.violations, []);
});

test("a platform override inside module territory wins by longest match", async () => {
  const res = await check(
    fixture({
      files: {
        "lib/nav.ts": `import { STAGES } from "@/lib/beta/stages";`,
        "lib/beta/stages.ts": `export const STAGES = [];`,
      },
      config: {
        boundaries: {
          modules: MODULES,
          aliases: { "@/": "" },
          platformOverrides: { "lib/beta/stages.ts": "pure model both surfaces need, neither should import the other" },
        },
      },
    }),
  );
  assert.deepEqual(res.violations, [], "the override makes it platform, so platform may import it");
});

test("single-file ownership matches an extensionless import specifier", () => {
  // An import never carries an extension while ownership entries name real files, so
  // without normalisation a single-file entry would never match an import of it.
  assert.equal(norm("lib/jobs/alpha.ts"), "lib/jobs/alpha");
  assert.equal(norm("lib/beta/index.ts"), "lib/beta");
  const owner = ownerOf("lib/jobs/alpha", { modules: MODULES, platformOverrides: {} });
  assert.equal(owner?.id, "alpha");
});

test("dynamic and re-export edges count, not just static imports", async () => {
  const res = await check(
    fixture({
      files: {
        "app/alpha/a.tsx": `const m = await import("@/lib/beta/thing");`,
        "app/alpha/b.tsx": `export { thing } from "@/lib/beta/thing";`,
        "lib/beta/thing.ts": `export const thing = 1;`,
      },
    }),
  );
  assert.equal(res.violations.length, 2, "both are build-time edges");
});

test("a bare package specifier is not a repo path", async () => {
  const res = await check(
    fixture({ files: { "app/alpha/page.tsx": `import React from "react";\nimport { z } from "zod";` } }),
  );
  assert.deepEqual(res.violations, []);
});

test("no modules declared is CANNOT_CHECK, not a pass", async () => {
  const fx = fixture({ files: { "app/alpha/page.tsx": `const x = 1;` } });
  fx.cfg = normalise({ searchDirs: ["app"], boundaries: { modules: [] } });
  const res = await check(fx);
  assert.ok(res.cannotCheck);
  assert.match(res.cannotCheck, /no modules declared/);
});

test("finding no files is CANNOT_CHECK, not a pass", async () => {
  const fx = fixture({ files: { "app/alpha/page.tsx": `const x = 1;` } });
  fx.cfg = normalise({ searchDirs: ["nowhere"], boundaries: { modules: MODULES } });
  const res = await check(fx);
  assert.ok(res.cannotCheck);
});
