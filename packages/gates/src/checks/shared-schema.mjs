// Fails the build when a migration changes a SHARED schema in a way that can break
// code it does not touch, without saying so.
//
// WHY THIS EXISTS. Shared schemas sit underneath every module. A migration written for
// one feature therefore lands underneath all of them, including the ones carrying a
// client's daily operations. A change to a module's own schema is contained; a change
// to a shared one is a breaking API change to the whole product and deserves treating
// as one.
//
// THIS IS NOT HYPOTHETICAL. One migration made a column NOT NULL on several child
// tables and left a whole family of write paths unable to insert. Nothing failed
// loudly: callers turned the database error into a warning string, so it surfaced a day
// later during a live check of something unrelated. A column constraint is a fine
// backstop against writing a WRONG row; it is no warning at all that the code can no
// longer write a RIGHT one.
//
// WHAT IT ASKS FOR. Not that you avoid these changes — that they are made
// expand-contract, and that the migration names what it affects:
//
//   EXPAND    add the new column or table nullable, backfill, deploy code that
//             writes both
//   CONTRACT  a LATER migration, after that code is live, adds the constraint or
//             drops the old thing
//
// The marker is not a bypass. It is the statement that somebody enumerated the
// consumers, which is the step that was skipped the time it went wrong — which is also
// why the acknowledgement has to carry substance rather than just exist.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { result } from "../core/report.mjs";

export const NAME = "schema";

/**
 * Operations that can break code the migration does not touch.
 *
 * Deliberately NOT here: ADD COLUMN nullable, CREATE TABLE, CREATE INDEX, adding a
 * policy or a grant. Those are the expand half of expand-contract and are safe by
 * construction — flagging them would train people to add the marker reflexively, which
 * is how a gate stops being read.
 */
export const DANGEROUS = [
  { id: "drop-table", re: /\bdrop\s+table\b/i, why: "every reader of that table breaks" },
  {
    id: "drop-column",
    re: /\balter\s+table\s+[^;]*?\bdrop\s+column\b/i,
    why: "every query selecting that column breaks",
  },
  {
    id: "rename",
    re: /\balter\s+table\s+[^;]*?\brename\b/i,
    why: "a rename is a drop and an add to everything that is not this migration",
  },
  {
    id: "set-not-null",
    re: /\balter\s+column\s+[^;]*?\bset\s+not\s+null\b/i,
    why: "every INSERT that omits the column starts failing, and callers swallow the error",
  },
  {
    id: "add-not-null-no-default",
    // ADD COLUMN … NOT NULL is safe WITH a default and breaks inserts without one.
    // The negative lookahead keeps the safe form out of the report.
    re: /\badd\s+column\s+(?:if\s+not\s+exists\s+)?(?!.*\bdefault\b)[^;,]*?\bnot\s+null\b/i,
    why: "existing INSERTs have no value for it; add it nullable with a default first",
  },
  {
    id: "alter-type",
    re: /\balter\s+column\s+[^;]*?\btype\b/i,
    why: "a type change can silently truncate or start rejecting values",
  },
  {
    id: "drop-constraint",
    re: /\bdrop\s+constraint\b/i,
    why: "an ON CONFLICT target that disappears turns upserts into duplicate-key errors",
  },
];

/**
 * Split into statements on `;`, ignoring line comments and dollar-quoted bodies.
 *
 * A function body full of semicolons would otherwise fragment into nonsense, and the
 * fragments would match rules that the real statement does not.
 */
export function statements(sql) {
  const out = [];
  let buf = "";
  let i = 0;
  let dollarTag = null;
  while (i < sql.length) {
    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        buf += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      buf += sql[i++];
      continue;
    }
    if (sql.startsWith("--", i)) {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end;
      continue;
    }
    const dollar = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
    if (dollar) {
      dollarTag = dollar[0];
      buf += dollarTag;
      i += dollarTag.length;
      continue;
    }
    if (sql[i] === ";") {
      out.push(buf);
      buf = "";
      i += 1;
      continue;
    }
    buf += sql[i++];
  }
  if (buf.trim()) out.push(buf);
  return out;
}

export async function run(root, cfg) {
  const s = cfg.schema;
  const dir = join(root, cfg.migrationsDir);

  let files;
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
  } catch (error) {
    return result({
      name: NAME,
      cannotCheck: `cannot read ${cfg.migrationsDir}: ${error.message}`,
    });
  }

  const touchesShared = (stmt) =>
    s.sharedSchemas.some((name) => new RegExp(`\\b${name}\\.`, "i").test(stmt));

  const violations = [];
  let checked = 0;
  let skipped = 0;

  for (const file of files) {
    const stamp = file.slice(0, 14);
    if (s.baseline && /^\d{14}$/.test(stamp) && stamp < s.baseline) {
      skipped += 1;
      continue;
    }
    checked += 1;
    const sql = readFileSync(join(dir, file), "utf8");

    // An acknowledgement, and the minimum substance one has to carry. A bare marker
    // with nothing after it is not an enumeration of consumers.
    const at = sql.toLowerCase().indexOf(s.marker);
    const acknowledged =
      at !== -1 &&
      sql.slice(at + s.marker.length).split("\n")[0].trim().length >= s.minReason;
    if (acknowledged) continue;

    for (const stmt of statements(sql)) {
      if (!touchesShared(stmt)) continue;
      for (const rule of DANGEROUS) {
        if (!rule.re.test(stmt)) continue;
        violations.push({
          file: `${cfg.migrationsDir}/${file}`,
          line: 1,
          kind: rule.id,
          subject: rule.why,
          snippet: stmt.trim().replace(/\s+/g, " ").slice(0, 110),
          hint:
            `do it expand-contract: add nullable, backfill, ship the code that ` +
            `writes it, THEN constrain in a later migration. If it is genuinely ` +
            `safe, say so in the migration and name what you checked: ` +
            `-- ${s.marker} <what breaks, and every write path you enumerated>`,
        });
      }
    }
  }

  return result({
    name: NAME,
    checked,
    violations,
    summary: skipped ? `${skipped} migration(s) before the baseline` : null,
  });
}
