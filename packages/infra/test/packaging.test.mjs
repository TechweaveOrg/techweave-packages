// What goes in the published tarball, asserted rather than trusted — the same two
// rules the gates package enforces on itself, because this repository is public and an
// npm unpublish is close to one-way. See packages/gates/test/packaging.test.mjs for
// the full reasoning; the helpers are duplicated rather than imported because
// importing another package's TEST FILE would register its tests against this
// package's working directory.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const EXPECTED = [
  "CHANGELOG.md",
  "LICENSE",
  "README.md",
  "bin/techweave-infra.mjs",
  "package.json",
  "src/config.mjs",
  "src/core/report.mjs",
  "src/index.mjs",
  "src/sources/live.mjs",
  "src/sources/local.mjs",
  "src/sources/vercel.mjs",
].sort();

const DENY = [
  /techweavetoolkit/i,
  /\bcin7\b/i,
  /\bshopify\b/i,
  /wonderweave/i,
  /\bcolbar\b/i,
  /\belderton\b/i,
  /\bczdj\b/i,
  /\b\d{3,}\s+(sites?|files?|queries|tenants|products)\b/i,
  /\b(eleven|eighteen|thirty-two)\s+\w+\s+(paths?|files?|advisories)\b/i,
];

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

export function packEntry(parsed) {
  if (Array.isArray(parsed)) return parsed[0] ?? null; // npm 11 and earlier
  if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.files)) return parsed;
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
  const entry = packEntry(JSON.parse(firstJsonValue(out)));
  if (!entry) throw new Error(`unrecognised npm pack shape: ${out.slice(0, 200)}`);
  return entry.files.map((f) => f.path);
}

test("the tarball contains exactly the expected files", () => {
  assert.deepEqual(
    packedFiles().sort(),
    EXPECTED,
    "the published file list changed — if intended, update EXPECTED in this test",
  );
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
  assert.deepEqual(offences, [], "keep the lesson, drop the forensics:\n" + offences.join("\n"));
});
