// Refuses a read that reaches PostgREST's row ceiling.
//
// WHY THIS EXISTS. PostgREST returns at most `max_rows` rows and SAYS NOTHING ABOUT
// IT. No error, no flag, no short-read signal — the caller gets a plausible number
// that is simply wrong. This is the defect class the application has had most of, and
// every shape below is one that shipped.
//
// SEVEN SHAPES, and the reason there are seven rather than one is that each of the
// last five was found slipping between the ones before it:
//
//   over       an oversized .limit() asks for a number that cannot happen
//   unbounded  a read with no limit is short without the caller being told
//   at         a limit or range exactly AT the ceiling cannot be told from a clamp
//   rpc        a set-returning function taking an array returns a row per thing
//              asked about, so its size is the caller's input
//   unordered  .range() with no .order() pages an unspecified order, so pages can
//              repeat rows and skip others and still look right
//   platform   a table whose size is the TENANT COUNT, read across all of them —
//              the scheduler stops seeing tenants past the ceiling
//   grouped    a grouped aggregate is STILL A READ; aggregating in the database
//              only removes the ceiling when the result is one row per group
//
// The ceiling is read from supabase/config.toml rather than hardcoded, so the gate
// moves if the project does. If it cannot be read, this reports CANNOT_CHECK — a gate
// that does not know the ceiling cannot judge a read against it.

import { readFileSync, readdirSync } from "node:fs";
import { relative, join } from "node:path";
import { statementAt, lineIndexer } from "../core/scan.mjs";
import { walkAll } from "../core/walk.mjs";
import {
  sqlFunctions,
  arrayTakingSetReturningFunctions,
  groupMultiplyingSetReturningFunctions,
  rowCeiling,
} from "../core/migrations.mjs";
import { result, againstRatchet } from "../core/report.mjs";

export const NAME = "maxrows";

/** The chained call following a `.from(`/`.rpc(`, tolerating a negative depth. */
const stmt = (text, at) => statementAt(text, at, { tolerateNegativeDepth: true });

/**
 * Is this `.from(` call inside a paging helper's builder? Look back a little way.
 *
 * The helper NAMES are config (`maxRows.pagedHelpers`), because the second adopter
 * already had its own — `fetchAll`/`pageAll`, documented in its conventions long
 * before this package existed — and a hardcoded "selectAll" would have flagged every
 * correctly-paged read in the repo. A rule that cries wolf on correct code is a rule
 * people route around.
 */
function insidePagedHelper(text, fromIndex, helpers) {
  const window = text.slice(Math.max(0, fromIndex - 400), fromIndex);
  return helpers.some((h) => window.includes(h));
}

/**
 * The variable a query chain is being assigned to, if any.
 *
 * A PostgREST query is often built across several statements — `let q = db.from(…)…;`
 * then `if (filter) q = q.eq(…);` then `await q.range(…)`. Reading only the statement
 * containing `.from(` sees none of the later half, and a properly-paged product picker
 * was reported as unbounded on exactly that shape.
 */
function assignedVariable(text, fromIndex) {
  const before = text.slice(Math.max(0, fromIndex - 200), fromIndex);
  const m = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]*$/.exec(before);
  return m ? m[1] : null;
}

/** Does `variable` get a bounding call anywhere later in the file? */
function boundedLater(text, fromIndex, variable, boundedMarkers) {
  const rest = text.slice(fromIndex);
  const re = new RegExp(`\\b${variable}\\b`, "g");
  let m;
  while ((m = re.exec(rest)) !== null) {
    const window = rest.slice(m.index, m.index + 400);
    if (boundedMarkers.some((marker) => window.includes(marker))) return true;
  }
  return false;
}

/**
 * Columns a chain filters on, for deciding whether it is bounded.
 *
 * The character class includes DIGITS. A column like `.in("v2_external_ref_id", …)`
 * was invisible to `[a-z_.]+` — the column extracted as nothing at all, so a
 * correctly id-bounded read was flagged as unfiltered. Same class of bug as the
 * numeric separator in `.limit(50_000)`: a pattern that almost matches real names
 * silently un-sees exactly the reads it half-covers.
 */
function filterColumns(chained) {
  return [...chained.matchAll(/\.(?:eq|in)\(\s*["'`]([a-z0-9_.]+)["'`]/g)].map((m) =>
    m[1].split(".").pop(),
  );
}

export async function run(root, cfg) {
  const m = cfg.maxRows;
  const notes = [];

  // The ceiling: from supabase config where one exists, or declared in the gates
  // config with a reason — for repos that manage the hosted project's settings
  // outside a local config.toml. If BOTH exist they must agree: a declared ceiling
  // that contradicts the file is not a preference, it is two sources of truth.
  let fileCeiling = null;
  let fileError = null;
  try {
    fileCeiling = rowCeiling(root, cfg.supabaseConfig, readFileSync);
  } catch (error) {
    fileError = error.message;
  }
  const declared = m.ceiling ?? null;
  if (declared !== null && fileCeiling !== null && declared !== fileCeiling) {
    return result({
      name: NAME,
      violations: [
        {
          file: cfg.supabaseConfig,
          line: 1,
          kind: "ceiling-mismatch",
          subject: `config declares ceiling ${declared}, ${cfg.supabaseConfig} says ${fileCeiling}`,
          hint: "two sources of truth — reconcile them; the declared value carries its own reason, so whichever is wrong, fix it at its source",
        },
      ],
    });
  }
  const ceiling = declared ?? fileCeiling;
  if (ceiling === null) {
    return result({
      name: NAME,
      cannotCheck:
        fileError !== null
          ? `could not read ${cfg.supabaseConfig} (${fileError}) and no maxRows.ceiling is declared — cannot judge a read against a ceiling it does not know`
          : `no max_rows in ${cfg.supabaseConfig} and no maxRows.ceiling declared — cannot judge a read against a ceiling it does not know`,
    });
  }

  // Both function-derived shapes come from ONE reading of the migrations.
  let arrayRpcs = new Map();
  let groupedRpcs = new Map();
  try {
    const dir = join(root, cfg.migrationsDir);
    const functions = sqlFunctions(
      () => readdirSync(dir),
      (f) => readFileSync(join(dir, f), "utf8"),
    );
    arrayRpcs = arrayTakingSetReturningFunctions(functions);
    groupedRpcs = groupMultiplyingSetReturningFunctions(functions);
  } catch (error) {
    return result({
      name: NAME,
      cannotCheck: `could not read migrations at "${cfg.migrationsDir}": ${error.message}`,
    });
  }

  let files;
  try {
    files = walkAll(root, cfg.searchDirs, {
      skip: new Set(cfg.skipDirs),
      extensions: cfg.extensions,
      includeTests: true,
    });
  } catch (error) {
    return result({ name: NAME, cannotCheck: error.message, notes });
  }

  const findings = [];

  for (const absolute of files) {
    const text = readFileSync(absolute, "utf8");
    const path = relative(root, absolute).split("\\").join("/");
    const lines = text.split("\n");
    const lineAt = lineIndexer(text);

    // ---- Shape one: a limit above the ceiling, and shape three at it -------
    lines.forEach((line, i) => {
      // A line that is only a comment talks ABOUT the ceiling; it is not a read.
      if (line.trim().startsWith("//") || line.trim().startsWith("*")) return;
      // Numeric separators are part of the number: `.limit(50_000)` read as `\d+`
      // matched "50" and then failed on the underscore, so the gate saw nothing at
      // all. One such call was live for weeks, counting over a read PostgREST had
      // already clamped.
      const re = /\.limit\(\s*(\d[\d_]*)\s*\)/g;
      let hit;
      while ((hit = re.exec(line)) !== null) {
        const n = Number(hit[1].replace(/_/g, ""));
        if (n > ceiling) {
          findings.push({
            file: path,
            line: i + 1,
            kind: "over",
            detail: `.limit(${n})`,
            snippet: line.trim().slice(0, 100),
          });
        } else if (n === ceiling) {
          // Not wrong by construction, but indistinguishable from a clamp: the
          // caller receives exactly max_rows rows and cannot tell whether that is
          // the answer or the ceiling.
          findings.push({
            file: path,
            line: i + 1,
            kind: "at",
            detail: `.limit(${n}) — exactly the ceiling`,
            snippet: line.trim().slice(0, 100),
          });
        }
      }
    });

    // ---- Shape three: a .range() spanning the ceiling ----------------------
    // LITERAL bounds only — a computed `.range(from, from + pageSize - 1)` is the
    // paging idiom and its span lives in a variable this cannot read.
    lines.forEach((line, i) => {
      if (line.trim().startsWith("//") || line.trim().startsWith("*")) return;
      const re = /\.range\(\s*(\d[\d_]*)\s*,\s*(\d[\d_]*)\s*\)/g;
      let hit;
      while ((hit = re.exec(line)) !== null) {
        const from = Number(hit[1].replace(/_/g, ""));
        const to = Number(hit[2].replace(/_/g, ""));
        const span = to - from + 1;
        if (span >= ceiling) {
          findings.push({
            file: path,
            line: i + 1,
            kind: "at",
            detail: `.range(${from}, ${to}) — ${span} rows, at or past the ceiling`,
            snippet: line.trim().slice(0, 100),
          });
        }
      }
    });

    // ---- Shape two: no limit at all, on a table that can outgrow the ceiling
    for (const hit of text.matchAll(/\.from\(\s*["'`]([a-z_]+)["'`]\s*\)/g)) {
      const table = hit[1];
      if (!m.largeTables.has(table)) continue;
      if (insidePagedHelper(text, hit.index, m.pagedHelpers)) continue;
      const chained = stmt(text, hit.index);
      if (!chained.includes(".select(")) continue;
      if (m.writeMarkers.some((marker) => chained.includes(marker))) continue;
      if (m.boundedMarkers.some((marker) => chained.includes(marker))) continue;

      const variable = assignedVariable(text, hit.index);
      if (variable && boundedLater(text, hit.index, variable, m.boundedMarkers)) continue;

      // Bounded by anything more specific than the workspace? Deliberately
      // generous: a filter on a specific parent usually returns few rows, and the
      // alternative is hundreds of findings nobody reads. The cost is a real false
      // negative — `.eq("catalogue_id", …)` over tens of thousands of lines is NOT
      // bounded — so a large read scoped to one parent still needs judgement. This
      // gate catches the whole-table shape, not every possible clamp.
      if (filterColumns(chained).some((col) => !m.nonBoundingFilters.has(col))) continue;

      findings.push({
        file: path,
        line: lineAt(hit.index) + 1,
        kind: "unbounded",
        detail: `.from("${table}") with no limit`,
        snippet: chained.trim().replace(/\s+/g, " ").slice(0, 100),
      });
    }

    // ---- Shape six: a PLATFORM table read across every tenant --------------
    for (const hit of text.matchAll(/\.from\(\s*["'`]([a-z_]+)["'`]\s*\)/g)) {
      const table = hit[1];
      if (!m.platformTables.has(table)) continue;
      if (insidePagedHelper(text, hit.index, m.pagedHelpers)) continue;
      const chained = stmt(text, hit.index);
      if (!chained.includes(".select(")) continue;
      if (m.writeMarkers.some((marker) => chained.includes(marker))) continue;
      if (m.boundedMarkers.some((marker) => chained.includes(marker))) continue;

      const variable = assignedVariable(text, hit.index);
      if (variable && boundedLater(text, hit.index, variable, m.boundedMarkers)) continue;

      // Scoped to ONE workspace? Then it is bounded in practice.
      //
      // `q = q.eq("tenant_id", …)` inside a conditional COUNTS AS UNSCOPED: a
      // fan-out that scopes itself when the event names a tenant still runs
      // unbounded when it does not, which is the dangerous path. So the
      // look-forward used above is deliberately NOT used here — a read is
      // cross-tenant unless the tenant predicate is unconditional in this
      // statement.
      if (
        new RegExp(`\\.(?:eq|in)\\(\\s*["'\`](?:[a-z_]+\\.)?${cfg.tenantColumn}["'\`]`).test(
          chained,
        )
      ) {
        continue;
      }

      if (filterColumns(chained).some((col) => !m.nonBoundingFilters.has(col))) continue;

      findings.push({
        file: path,
        line: lineAt(hit.index) + 1,
        kind: "platform",
        detail: `.from("${table}") across every tenant with no limit`,
        snippet: chained.trim().replace(/\s+/g, " ").slice(0, 100),
      });
    }

    // ---- Shape five: .range() paging with no .order() ----------------------
    // PostgREST's row order is unspecified without one, so successive pages can
    // repeat rows and skip others — and the loop still terminates on a short page,
    // and the total still looks plausible. Two of these were live driving WRITES,
    // so skipped products kept a stale cache.
    for (const hit of text.matchAll(/\.from\(\s*["'`]([a-z_]+)["'`]\s*\)/g)) {
      if (!m.largeTables.has(hit[1])) continue;
      const chained = stmt(text, hit.index);
      if (!chained.includes(".range(") || chained.includes(".order(")) continue;
      const variable = assignedVariable(text, hit.index);
      if (
        variable &&
        new RegExp(`\\b${variable}\\b[\\s\\S]{0,400}?\\.order\\(`).test(text.slice(hit.index))
      ) {
        continue;
      }
      findings.push({
        file: path,
        line: lineAt(hit.index) + 1,
        kind: "unordered",
        detail: `.range() on "${hit[1]}" with no .order() — pages can overlap or skip`,
        snippet: chained.trim().replace(/\s+/g, " ").slice(0, 100),
      });
    }

    // ---- Shape four: an array-taking set-returning RPC, not chunked --------
    for (const hit of text.matchAll(/\.rpc\(\s*["'`]([a-z_]+)["'`]/g)) {
      const fn = hit[1];
      if (!arrayRpcs.has(fn)) continue;
      // Self-paging functions are exempt by name, with the rationale beside the
      // entry — an allowlist with a stated admission test, not a baseline.
      if (Object.hasOwn(m.pagedRpcs, fn)) continue;
      // Chunked if a `chunk(` loop opens within reach above the call. The look-back
      // is generous on purpose: the loop head and the call are often separated by
      // the argument builder, and a rule that cries wolf on correctly-chunked code
      // is a rule people route around.
      if (/\bchunk\s*\(/.test(text.slice(Math.max(0, hit.index - 1200), hit.index))) continue;
      findings.push({
        file: path,
        line: lineAt(hit.index) + 1,
        kind: "rpc",
        detail: `.rpc("${fn}") — set-returning, takes an array, not chunked`,
        snippet: text.slice(hit.index, hit.index + 100).replace(/\s+/g, " "),
      });
    }

    // ---- Shape seven: a grouped aggregate that bounds nothing --------------
    for (const hit of text.matchAll(/\.rpc\(\s*["'`]([a-z_]+)["'`]/g)) {
      const entry = groupedRpcs.get(hit[1]);
      if (!entry) continue;
      findings.push({
        file: path,
        line: lineAt(hit.index) + 1,
        kind: "grouped",
        detail: `.rpc("${hit[1]}") — ${entry.fn} ${entry.why}, returns a row set with no LIMIT`,
        snippet: text.slice(hit.index, hit.index + 100).replace(/\s+/g, " "),
      });
    }
  }

  // Each shape against its OWN baseline — a file may legitimately carry debt of one
  // kind and none of another.
  const { above, debt, improved } = againstRatchet(findings, m.baselines);

  const count = (kind) => findings.filter((f) => f.kind === kind).length;
  const summary =
    debt > 0
      ? `ceiling ${ceiling}; baselined: ${count("over")} oversized, ` +
        `${count("unbounded")} unbounded, ${count("platform")} cross-tenant platform, ` +
        `${count("grouped")} grouped aggregates`
      : `ceiling ${ceiling}`;

  return result({
    name: NAME,
    checked: files.length,
    violations: above.map((f) => ({ ...f, hint: HINTS[f.kind] })),
    debt,
    improved,
    summary,
    notes,
  });
}

/** What to do about each shape, so a failure carries its own remedy. */
const HINTS = {
  over: "the number asked for cannot happen — page it with the repo's paging helper, or bound it genuinely",
  unbounded: "page it with the repo's paging helper, or make the read genuinely bounded",
  at: "a read at the ceiling cannot be told apart from a clamp — page it or lower it",
  rpc: "chunk() the array the function takes",
  unordered: "add .order() on a stable key, or use the repo's paging helper",
  platform:
    "the scheduler stops seeing tenants past the ceiling — page the work list, or aggregate it",
  grouped: "return jsonb, or LIMIT inside the function",
};
