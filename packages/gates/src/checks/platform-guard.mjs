// Refuses a read of platform-telemetry data that does not call the superadmin guard.
//
// WHY THIS IS KEYED ON THE DATA, NOT THE DIRECTORY. The obvious rule — "every file
// under app/admin/ mentions the guard" — fails twice on a real codebase, and both
// failures were already live when this was written:
//
//   * The cross-tenant readers do not live under the admin route at all. They sit in
//     `lib/`, imported by the page. A directory rule protects the file that RENDERS
//     and not the file that READS, and a reader in `lib/` is importable from anywhere.
//   * The session-exempt surfaces are under `app/api/`. Where a middleware exempts
//     `/api/cron/` from session checks, a new file on that path is publicly reachable
//     the moment it merges.
//
// So the rule is: ANY file naming a telemetry object must call the guard, wherever it
// sits. The only exceptions are background paths carrying their own authentication —
// a signed webhook, a cron secret — and those are listed individually with the
// authentication they carry, because a directory rule is what this check replaces.
//
// THE PROTECTED SET IS DERIVED FROM THE MIGRATIONS. A hand-written list is a second
// copy of the schema and it goes stale in the dangerous direction: a table added later
// keeps no protection and nobody is told.

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { walkAll } from "../core/walk.mjs";
import { migrationReader } from "../core/migrations.mjs";
import { searchDirsFor } from "../config.mjs";
import { result } from "../core/report.mjs";

export const NAME = "platform";

/**
 * Code with every comment removed.
 *
 * LINE COMMENTS FIRST, AND THE ORDER IS THE WHOLE THING. Stripping block comments
 * first lets a line comment that happens to contain a slash-star sequence — prose
 * mentioning a path with a glob, say — open a block comment that then swallows every
 * line down to the next real doc comment. That is not hypothetical: it ate the guard
 * call this check was written to find, and reported the file as unguarded. A prose
 * sequence must never be able to change what the checker sees as code.
 */
export function withoutComments(text) {
  return text.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

/**
 * Which of `names` appear as STRING LITERALS, comments stripped per line.
 *
 * A comment naming a table is documentation — this very file names several — and
 * flagging it would train people to describe the schema less clearly, which is the
 * opposite of what we want.
 */
export function literalNames(text, names) {
  const found = new Set();
  for (const rawLine of text.split("\n")) {
    const line = rawLine.replace(/\/\/.*$/, "").replace(/^\s*\*.*$/, "");
    for (const name of names) {
      if (
        line.includes(`"${name}"`) ||
        line.includes(`'${name}'`) ||
        line.includes(`\`${name}\``)
      ) {
        found.add(name);
      }
    }
  }
  return found;
}

/**
 * The protected set, in two passes — and the second pass is the point.
 *
 * A TABLE is telemetry when its NAME says so. A FUNCTION is telemetry when its BODY
 * TOUCHES one of those tables, not when its name happens to start with a telemetry
 * word. That distinction is not pedantry: functions here begin with verbs
 * (`prune_…`, `record_…`), so a prefix rule missed both — and one of the two was a
 * DELETE. Keying on what a function reads and writes is the same principle as keying
 * the whole check on the data rather than the directory.
 */
export function telemetryObjects(readDir, readFile, { schema, prefixes }) {
  const files = readDir()
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const sources = files.map((f) => readFile(f));
  const objects = new Map();
  const s = schema.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  for (const sql of sources) {
    for (const m of sql.matchAll(
      new RegExp(`create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?${s}\\.([a-z0-9_]+)`, "gi"),
    )) {
      if ([...prefixes].some((p) => m[1].startsWith(p))) objects.set(m[1], "table");
    }
  }

  const tables = [...objects.keys()];
  for (const sql of sources) {
    for (const m of sql.matchAll(
      new RegExp(`create\\s+(?:or\\s+replace\\s+)?function\\s+${s}\\.([a-z0-9_]+)\\s*\\(`, "gi"),
    )) {
      // From the signature to the end of its dollar-quoted body.
      const tag = /\$([A-Za-z_]*)\$/.exec(sql.slice(m.index, m.index + 1500));
      if (!tag) continue;
      const bodyStart = m.index + tag.index + tag[0].length;
      const bodyEnd = sql.indexOf(tag[0], bodyStart);
      const body = bodyEnd === -1 ? sql.slice(bodyStart) : sql.slice(bodyStart, bodyEnd);
      if (tables.some((t) => new RegExp(`${s}\\.${t}\\b`).test(body))) {
        objects.set(m[1], "function");
      }
    }
  }
  return objects;
}

export async function run(root, cfg) {
  const p = cfg.platform;

  let objects;
  try {
    const reader = migrationReader(root, cfg.migrationsDir);
    objects = telemetryObjects(reader.readDir, reader.readFile, {
      schema: p.telemetrySchema,
      prefixes: p.telemetryPrefixes,
    });
  } catch (error) {
    return result({
      name: NAME,
      cannotCheck: `could not read migrations at "${cfg.migrationsDir}": ${error.message}`,
    });
  }

  // NOT A PASS. An empty protected set means the derivation broke rather than the
  // schema being clean, and a check that cannot fail has told you nothing.
  if (objects.size === 0) {
    return result({
      name: NAME,
      cannotCheck:
        `no telemetry objects found in the migrations — with prefixes ` +
        `[${[...p.telemetryPrefixes].join(", ")}] on schema "${p.telemetrySchema}", ` +
        `that means the derivation is broken, not that the schema is clean`,
    });
  }

  let files;
  try {
    files = walkAll(root, searchDirsFor(cfg, NAME), {
      skip: new Set(cfg.skipDirs),
      extensions: cfg.extensions,
      includeTests: true,
    });
  } catch (error) {
    return result({ name: NAME, cannotCheck: error.message });
  }

  // A MATERIALISED ARRAY, not the Map's iterator. An iterator is consumed by the
  // first file it is used on, so every subsequent file matched nothing and the check
  // reported a clean pass. Caught by asking why "0 readers" was not 1.
  const names = [...objects.keys()];

  const violations = [];
  const guarded = [];

  for (const absolute of files) {
    const text = readFileSync(absolute, "utf8");
    const path = relative(root, absolute).split("\\").join("/");

    const named = literalNames(text, names);
    if (named.size === 0) continue;

    if (Object.hasOwn(p.backgroundReaders, path)) {
      guarded.push({ path, why: p.backgroundReaders[path] });
      continue;
    }

    // A CALL, in code — not the word in a comment. The first version of this check
    // tested for the bare identifier and passed a file whose only mention was a
    // comment explaining that the guard existed elsewhere. That is the same defect
    // as a check that has only ever passed.
    if (withoutComments(text).includes(`${p.guard}(`)) {
      guarded.push({ path, why: `calls ${p.guard}()` });
      continue;
    }

    violations.push({
      file: path,
      line: 1,
      kind: "unguarded-telemetry-read",
      subject: [...named].join(", "),
      hint:
        `call ${p.guard}() in the file that READS it — not only in the page that ` +
        `renders it, since a reader in lib/ is importable from anywhere. If this is ` +
        `genuinely background work, add it to platform.backgroundReaders with the ` +
        `authentication it carries instead.`,
    });
  }

  return result({
    name: NAME,
    checked: files.length,
    violations,
    summary:
      `${objects.size} telemetry objects, ${guarded.length} reader(s)` +
      (violations.length === 0 ? " all guarded" : ""),
    notes: violations.length === 0 ? guarded.map((g) => `${g.path} — ${g.why}`) : [],
  });
}
