// What goes in the published tarball, asserted rather than trusted.
//
// WHY THIS IS A GATE AND NOT A HABIT. This package is published PUBLICLY, and an
// unpublish is close to one-way: npm allows it for 72 hours, after which the name is
// burned. So a file or a sentence that should not have shipped cannot be taken back.
// That asymmetry is exactly the shape that deserves a check rather than care.
//
// Two things are asserted, because there are two ways to leak:
//
//   1. A FILE. The `files` allowlist in package.json currently excludes `fixtures/`,
//      which holds a real application's table names, its debt baselines and the file
//      paths that carry them. Broaden that field — or delete it, which makes npm
//      publish almost everything — and the next publish ships all of it.
//
//   2. A SENTENCE. The comments in this package are its most valuable part: they say
//      why each check is shaped the way it is, and several exist because something
//      shipped. They must carry the LESSON without the FORENSICS. "A fixed window
//      missed the payload and reported it as advisory" teaches as much as the version
//      naming the product, the file count and the release it was fixed in — and does
//      not publish a defect ledger for a private application.
//
// A filename check alone would not catch (2), which is the one a future edit is most
// likely to reintroduce.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Exactly what may ship. Adding a file here should be a deliberate edit. */
const EXPECTED = [
  "CHANGELOG.md",
  "LICENSE",
  "README.md",
  "bin/techweave-gates.mjs",
  "package.json",
  "src/checks/design-tokens.mjs",
  "src/checks/max-rows.mjs",
  "src/checks/module-boundaries.mjs",
  "src/checks/platform-guard.mjs",
  "src/checks/shared-schema.mjs",
  "src/checks/tenant-scoping.mjs",
  "src/config.mjs",
  "src/core/migrations.mjs",
  "src/core/report.mjs",
  "src/core/scan.mjs",
  "src/core/walk.mjs",
  "src/index.mjs",
].sort();

/**
 * Terms that must not appear in anything published.
 *
 * Not a secret list — none of this is a credential. It is the set of things that
 * identify a private application or quantify its defects, which is information a
 * client could find and nobody gains from publishing.
 */
const DENY = [
  /techweavetoolkit/i,
  /\bcin7\b/i,
  /\bshopify\b/i,
  /wonderweave/i,
  /\bcolbar\b/i,
  /\belderton\b/i,
  /\bczdj\b/i,
  // Specific defect counts, e.g. "1437 sites", "543 files", "eleven write paths".
  /\b\d{3,}\s+(sites?|files?|queries|tenants|products)\b/i,
  /\b(eleven|eighteen|thirty-two)\s+\w+\s+(paths?|files?|advisories)\b/i,
];

/**
 * The first complete JSON value in `text`, ignoring anything before or after it.
 *
 * WHY THIS IS NOT `slice(indexOf("["))`. It was, and it passed on a Windows machine
 * with npm 11.13 and failed in CI on npm@latest with "Unexpected non-whitespace
 * character after JSON": that npm writes something after the array. Slicing to the end
 * of stdout therefore hands JSON.parse the array plus a trailer.
 *
 * It is also not the shared `scan()` from core/scan.mjs, deliberately. That scanner
 * understands JavaScript, so it treats `//` as a line comment — and this output is full
 * of tarball URLs. Bracket matching here has to be JSON-aware and nothing more: track
 * depth, skip string contents, honour escapes.
 */
export function firstJsonValue(text) {
  const start = text.search(/[[{]/);
  if (start === -1) throw new Error(`no JSON in npm output: ${text.slice(0, 200)}`);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated JSON in npm output: ${text.slice(start, start + 200)}`);
}

/**
 * The one pack result, whatever shape this npm reports it in.
 *
 * THE SHAPE IS NOT STABLE ACROSS MAJORS. npm 11 emits an ARRAY of results; npm 12
 * emits an OBJECT KEYED BY PACKAGE NAME. Reading `parsed[0].files` works on the first
 * and throws "Cannot read properties of undefined" on the second — which is how this
 * gate failed in CI while passing locally, twice, on two different causes.
 *
 * The inner result is identical in both: `{ files: [{ path, size }], entryCount, … }`.
 * So normalise the wrapper and leave the rest alone.
 */
export function packEntry(parsed) {
  if (Array.isArray(parsed)) return parsed[0] ?? null; // npm 11 and earlier
  if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.files)) return parsed; // a bare result object
    const first = Object.values(parsed)[0]; // npm 12: keyed by package name
    if (first && Array.isArray(first.files)) return first;
  }
  return null;
}

function packedFiles() {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    encoding: "utf8",
    cwd: process.cwd(),
    shell: process.platform === "win32",
  });
  let parsed;
  try {
    parsed = JSON.parse(firstJsonValue(out));
  } catch (error) {
    // Say what was actually received. A packaging gate that fails opaquely is a
    // packaging gate somebody deletes.
    throw new Error(`could not read \`npm pack --json\` output: ${error.message}`);
  }
  const entry = packEntry(parsed);
  if (!entry) {
    throw new Error(
      `\`npm pack --json\` returned a shape this gate does not recognise (npm ` +
        `${process.env.npm_config_user_agent ?? "unknown"}): ` +
        `${JSON.stringify(parsed).slice(0, 300)}`,
    );
  }
  return entry.files.map((f) => f.path);
}

test("the JSON extractor stops at the end of the value, not the end of stdout", () => {
  // The regression, caught by CI on a newer npm than the development machine had:
  // `slice(indexOf("["))` handed JSON.parse the array PLUS whatever npm wrote after
  // it, and the packaging gate failed with a SyntaxError instead of a verdict.
  const trailing = '[{"files":[{"path":"x"}]}]\nnpm notice done\n{"other":1}';
  assert.equal(JSON.parse(firstJsonValue(trailing))[0].files[0].path, "x");

  // And it must be JSON-aware rather than JavaScript-aware: this output is full of
  // tarball URLs, and a `//` inside a string is not a comment.
  const withUrl = '[{"tarball":"https://registry.npmjs.org/a/-/a-1.tgz","files":[]}]';
  assert.equal(JSON.parse(firstJsonValue(withUrl))[0].tarball.includes("//"), true);

  // A bracket inside a string must not close the value early.
  const bracketInString = '[{"path":"weird][name","files":[]}]';
  assert.equal(firstJsonValue(bracketInString), bracketInString);
});

test("the pack result is read on npm 11's shape and npm 12's alike", () => {
  // npm 11 emits an array; npm 12 emits an object keyed by package name. The inner
  // result is identical, so only the wrapper needs normalising — and reading
  // `parsed[0].files` is what broke this gate in CI while it passed locally.
  const files = [{ path: "src/index.mjs" }];
  assert.deepEqual(packEntry([{ files }]).files, files, "npm 11: array of results");
  assert.deepEqual(
    packEntry({ "@scope/name": { files } }).files,
    files,
    "npm 12: keyed by package name",
  );
  assert.deepEqual(packEntry({ files }).files, files, "a bare result object");

  // Anything else must be refused rather than read past, so the failure names the
  // shape instead of throwing a TypeError three frames later.
  assert.equal(packEntry(null), null);
  assert.equal(packEntry([]), null);
  assert.equal(packEntry({ nope: 1 }), null);
});

test("the tarball contains exactly the expected files", () => {
  const actual = packedFiles().sort();
  assert.deepEqual(
    actual,
    EXPECTED,
    "the published file list changed — if that is intended, update EXPECTED in this test",
  );
});

test("the tarball excludes the fixture, which names a real application's tables", () => {
  const actual = packedFiles();
  const leaked = actual.filter((p) => /^fixtures\//.test(p) || /^test\//.test(p));
  assert.deepEqual(leaked, [], "fixtures and tests must never ship");
});

test("nothing published names a private application or counts its defects", () => {
  const offences = [];
  for (const rel of packedFiles()) {
    const text = readFileSync(join(process.cwd(), rel), "utf8");
    for (const pattern of DENY) {
      const hit = pattern.exec(text);
      if (hit) {
        const line = text.slice(0, hit.index).split("\n").length;
        offences.push(`${rel}:${line} matched ${pattern} — "${hit[0]}"`);
      }
    }
  }
  assert.deepEqual(
    offences,
    [],
    "keep the lesson, drop the forensics — these ship publicly and cannot be unpublished:\n" +
      offences.join("\n"),
  );
});
