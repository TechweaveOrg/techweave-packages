// Reading facts out of the migration files, so an allowlist can be VERIFIED rather
// than trusted.
//
// THIS IS THE ANTI-DRIFT MECHANISM AND IT IS THE MOST IMPORTANT THING IN THE PACKAGE.
//
// A hand-maintained exemption list drifts in the dangerous direction: a table that
// LATER gains tenant_id keeps its blanket exemption, and every query on it silently
// stops being checked. That has already happened: a comment asserting a column did
// not exist, written days after that column was added.
//
// So the exemption list is not an input the gate believes. It is a claim the gate
// checks against the migrations, and a stale entry fails the build.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A reader pair over a migrations directory, for injection in tests. */
export function migrationReader(root, migrationsDir) {
  const dir = join(root, migrationsDir);
  return {
    readDir: () => readdirSync(dir),
    readFile: (file) => readFileSync(join(dir, file), "utf8"),
  };
}

/**
 * Which tables the MIGRATIONS say carry the tenant column, and which tables exist
 * at all.
 *
 * Reads `create table` plus any later `add column`, because the column was added to
 * eight existing tables well after they were created. Bare table names, matching how
 * the query scan sees them — a name colliding across schemas counts as scoped if
 * either one is, which is the safe direction for a list whose only job is to refuse
 * a WRONG exemption.
 */
export function tenantColumnsFromMigrations(readDir, readFile, tenantColumn = "tenant_id") {
  const scoped = new Set();
  const known = new Set();
  const col = tenantColumn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const files = readDir()
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const sql = readFile(file);
    for (const m of sql.matchAll(
      /create\s+table\s+(?:if\s+not\s+exists\s+)?[a-z0-9_]+\.([a-z0-9_]+)\s*\(([\s\S]*?)\n\);/gi,
    )) {
      known.add(m[1]);
      if (new RegExp(`^\\s*${col}\\s`, "im").test(m[2])) scoped.add(m[1]);
    }
    for (const m of sql.matchAll(
      new RegExp(
        `alter\\s+table\\s+(?:if\\s+exists\\s+)?[a-z0-9_]+\\.([a-z0-9_]+)\\s+add\\s+column\\s+(?:if\\s+not\\s+exists\\s+)?${col}\\b`,
        "gi",
      ),
    )) {
      scoped.add(m[1]);
    }
  }
  return { scoped, known };
}

/**
 * Exemptions that are now wrong: a table declared tenantless that actually HAS the
 * column. Each of these must be removed from the config, not explained.
 */
export function staleExemptions(tenantless, scoped) {
  return [...tenantless].filter((table) => scoped.has(table));
}

/**
 * Every SQL function the migrations declare, PARSED rather than regexed.
 *
 * WHY A PARSER. The single regex this replaced — `\(([\s\S]*?)\)\s*returns\s+
 * (table|setof)` — cannot tell where a parameter list ENDS: a non-greedy capture
 * from one function's opening paren happily runs past its own `returns jsonb` and
 * closes on the NEXT function's `returns table`, so one function's parameters are
 * read as belonging to another. That produced a real false entry and it produces
 * them in the direction that matters: a wrong name here makes the gate flag correct
 * call sites, which is how a gate loses its readers.
 *
 * Returns `{ schema, name, params, returns, body, file }` per definition, last
 * definition winning, so every shape derived from functions comes from one reading.
 */
export function sqlFunctions(readDir, readFile) {
  const byName = new Map();
  for (const file of readDir()
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const sql = readFile(file);
    const heads = /create\s+(?:or\s+replace\s+)?function\s+([a-z_]+)\.([a-z_]+)\s*\(/gi;
    let head;
    while ((head = heads.exec(sql)) !== null) {
      const [, schema, name] = head;
      const open = head.index + head[0].length - 1;
      // The parameter list, brackets balanced — a default value may itself
      // contain parentheses.
      let depth = 0;
      let close = -1;
      for (let i = open; i < sql.length; i++) {
        if (sql[i] === "(") depth++;
        else if (sql[i] === ")") {
          depth--;
          if (depth === 0) {
            close = i;
            break;
          }
        }
      }
      if (close === -1) continue;
      const params = sql.slice(open + 1, close);
      const returns = /^\s*returns\s+(table|setof|[a-z_]+)/i.exec(
        sql.slice(close + 1, close + 200),
      );
      if (!returns) continue;
      // The body, between the dollar-quote tags that follow the signature.
      const tag = /\$([A-Za-z_]*)\$/.exec(sql.slice(close, close + 800));
      let body = "";
      if (tag) {
        const bodyStart = close + tag.index + tag[0].length;
        const bodyEnd = sql.indexOf(tag[0], bodyStart);
        body = bodyEnd === -1 ? sql.slice(bodyStart) : sql.slice(bodyStart, bodyEnd);
      }
      byName.set(name, { schema, name, params, returns: returns[1].toLowerCase(), body, file });
    }
  }
  return byName;
}

/**
 * Set-returning functions that take an ARRAY parameter.
 *
 * `returns table (...)` / `returns setof` is what makes the result a row set the
 * ceiling can clamp; an array parameter is what makes its SIZE the caller's input
 * rather than a fixed number of groups. Derived rather than listed, for the same
 * reason tenant columns are: a hand-kept list is a second copy of the schema, and
 * the copy is what goes stale — and a wrong entry here would REMOVE a finding,
 * which is the one failure mode a gate cannot report on itself.
 */
export function arrayTakingSetReturningFunctions(functions) {
  const found = new Map();
  for (const [name, fn] of functions) {
    if (fn.returns !== "table" && fn.returns !== "setof") continue;
    // `text[]`, `uuid[]`, `uuid []` — read from the parameter list, so a default
    // value mentioning brackets cannot be confused for a declaration.
    if (/\b(?:[a-z_]+(?:\.[a-z_]+)?)\s*\[\s*\]/i.test(fn.params)) {
      found.set(name, `${fn.schema}.${name}`);
    }
  }
  return found;
}

const GROUP_DATE_KEY = /::date|date_trunc|\bday\b|\bmonth\b|_at\b|_date\b/i;

/**
 * Grouped aggregates whose group count MULTIPLIES, returning a row set with no LIMIT.
 *
 * Aggregating in the database is the documented answer to the row ceiling — and it
 * only removes the ceiling when the RESULT is one row per group. A `returns table`
 * grouped aggregate is still a read and the ceiling still clamps it.
 *
 * THE ADMISSION TEST IS DELIBERATELY NARROW, because a rule that fires on every
 * grouped function trains people to ignore it. A single grouping column over a
 * VOCABULARY — a status, a stage, a hold reason — cannot cross a thousand groups.
 * Two shapes can: three or more grouping expressions, where the count is a PRODUCT
 * of dimensions; and a date or time bucket among the keys, where the count grows
 * with time on its own without the data widening at all.
 */
export function groupMultiplyingSetReturningFunctions(functions) {
  const found = new Map();
  for (const [name, fn] of functions) {
    if (fn.returns !== "table" && fn.returns !== "setof") continue;
    // A LIMIT in the body means the function bounds its own result, whatever the
    // group count is.
    if (/\blimit\b/i.test(fn.body)) continue;
    const groupings = [
      ...fn.body.matchAll(
        /\bgroup\s+by\b([\s\S]{0,300}?)(?:\border\s+by\b|\bhaving\b|\blimit\b|;|$)/gi,
      ),
    ].map((m) =>
      m[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    );
    if (groupings.length === 0) continue;
    const widest = groupings.reduce((a, keys) => Math.max(a, keys.length), 0);
    const dated = groupings.some((keys) => keys.some((k) => GROUP_DATE_KEY.test(k)));
    if (widest >= 3 || dated) {
      found.set(name, {
        fn: `${fn.schema}.${name}`,
        why: dated ? "groups by a date/time bucket" : `groups by ${widest} dimensions`,
      });
    }
  }
  return found;
}

/**
 * The row ceiling PostgREST applies, read from `supabase/config.toml`.
 *
 * Read rather than hardcoded: if the project raises or lowers `max_rows`, the gate
 * must move with it and not silently keep the old number. Returns null when it
 * cannot be determined, which the caller must treat as CANNOT_CHECK — a gate that
 * does not know the ceiling cannot judge a read against it.
 */
export function rowCeiling(root, configPath, readFileSync_) {
  const toml = readFileSync_(join(root, configPath), "utf8");
  const m = /^\s*max_rows\s*=\s*(\d+)/m.exec(toml);
  return m ? Number(m[1]) : null;
}

/**
 * Exemptions naming a table the migrations have never heard of.
 *
 * Softer than a stale exemption and reported as a note rather than a violation: a
 * table can legitimately live outside the migrations (`auth.users`, storage's
 * `objects`), and that is exactly what the notTenantData list is for. But a typo
 * lands here too, and a typo means a real table is being checked under a name
 * nobody exempted — or worse, not checked at all.
 */
export function unknownExemptions(tenantless, known, alsoKnown = new Set()) {
  return [...tenantless].filter((table) => !known.has(table) && !alsoKnown.has(table));
}
