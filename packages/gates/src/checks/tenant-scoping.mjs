// Refuses a query against a tenant-scoped table that carries no tenant predicate.
//
// WHY THIS EXISTS. Module data is read and written through the SERVICE ROLE client,
// which bypasses RLS by design. The schema-USAGE wall stops a browser, not server
// code. So in a module query the `.eq("tenant_id", …)` IS the tenant isolation —
// there is nothing beneath it. A column alone only means someone CAN filter. This is
// what makes them.
//
// The check is deliberately shallow: it reads the chained call following each
// `.from("table")` and looks for a tenant predicate in it. That catches the mistake
// it is aimed at — a forgotten filter — and will occasionally want an explicit
// exemption, which is a comment on the line rather than a silent pass.

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { statementAt, balanced, attachedComment, lineIndexer } from "../core/scan.mjs";
import { walkAll } from "../core/walk.mjs";
import {
  migrationReader,
  tenantColumnsFromMigrations,
  staleExemptions,
  unknownExemptions,
} from "../core/migrations.mjs";
import { result } from "../core/report.mjs";

export const NAME = "tenancy";

/** Severity order for triage: a write that crosses tenants outranks a read. */
const SEVERITY = { delete: 0, update: 1, "write-without-tenant": 2, select: 3 };

export async function run(root, cfg) {
  const t = cfg.tenancy;
  const tenantless = new Set(Object.keys(t.tenantless));
  const notTenantData = new Set(Object.keys(t.notTenantData));
  const notes = [];

  // ---------------------------------------------------------------------------
  // First: is the exemption list still true? A stale exemption silently switches
  // off checking for every query on that table, so this runs before the scan and
  // fails the build on its own.
  // ---------------------------------------------------------------------------
  let scoped;
  let known;
  try {
    const reader = migrationReader(root, cfg.migrationsDir);
    ({ scoped, known } = tenantColumnsFromMigrations(
      reader.readDir,
      reader.readFile,
      cfg.tenantColumn,
    ));
  } catch (error) {
    return result({
      name: NAME,
      cannotCheck: `could not read migrations at "${cfg.migrationsDir}": ${error.message}`,
    });
  }

  const stale = staleExemptions(tenantless, scoped);
  if (stale.length) {
    return result({
      name: NAME,
      violations: stale.map((table) => ({
        file: `${cfg.migrationsDir}/`,
        line: 0,
        kind: "stale exemption",
        subject: table,
        hint:
          `"${table}" is listed as tenantless but the migrations give it ` +
          `${cfg.tenantColumn}. Remove the entry — every query on it is currently ` +
          `unchecked. Recorded reason was: ${t.tenantless[table]}`,
      })),
      notes,
    });
  }

  const unknown = unknownExemptions(tenantless, known, notTenantData);
  if (unknown.length) {
    notes.push(
      `note: ${unknown.length} exemption(s) name a table the migrations do not ` +
        `declare (${unknown.join(", ")}). Legitimate for auth/storage tables; ` +
        `otherwise check for a typo, which would leave a real table unexempted.`,
    );
  }

  // ---------------------------------------------------------------------------
  // The scan.
  // ---------------------------------------------------------------------------
  let files;
  try {
    files = walkAll(root, cfg.searchDirs, {
      skip: new Set(cfg.skipDirs),
      extensions: cfg.extensions,
    });
  } catch (error) {
    return result({ name: NAME, cannotCheck: error.message, notes });
  }

  const violations = [];
  let checked = 0;
  let exempted = 0;

  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const lines = source.split(/\r?\n/);
    const lineAt = lineIndexer(source);
    const rel = relative(root, file).replace(/\\/g, "/");

    // -- Table reads and writes ---------------------------------------------
    for (const match of source.matchAll(/\.from\(\s*["'`]([a-z0-9_]+)["'`]\s*\)/g)) {
      const table = match[1];
      if (tenantless.has(table) || notTenantData.has(table)) continue;

      const lineIndex = lineAt(match.index);
      const statement = statementAt(source, match.index);

      // The marker may sit ABOVE the .from() or anywhere INSIDE the chained call:
      // a reason is often written next to the .select() it explains, which is
      // below the .from(). Look at both.
      const exemptWindow = [
        lines.slice(Math.max(0, lineIndex - 5), lineIndex + 1).join("\n"),
        statement,
      ].join("\n");
      if (exemptWindow.includes(t.exemptMarker)) {
        exempted++;
        continue;
      }

      checked++;

      // A WRITE carries its tenant in the ROW, not in a predicate. Requiring an
      // .eq() on an insert would be asking for something meaningless.
      const writeMatch = /\.(insert|upsert)\(/.exec(statement);
      if (writeMatch) {
        const args = balanced(statement, writeMatch.index + writeMatch[0].length - 1);
        if (args.includes(cfg.tenantColumn)) continue;

        // Otherwise the payload borrows a variable built elsewhere —
        // `.insert(rows)`, `.insert(rows.slice(i, i + 500))`,
        // `.insert({ ...row, elements: … })`. Take the leading identifier AND
        // anything spread in, then look for it being built with the tenant column
        // ANYWHERE in the file.
        //
        // Deliberately file-wide rather than a window. A 4000-character look-back
        // missed the payload in most cases and reported them as advisory, which is
        // what let a real one hide among them — a whole family of write paths was
        // broken the same way and swallowed into a warning nobody read. A
        // same-named variable elsewhere in the file could in principle excuse a
        // real omission — that is the right trade, because this check BLOCKS, so a
        // false positive stops the build and gets looked at.
        const names = [
          /^\s*([A-Za-z_]\w*)/.exec(args)?.[1],
          ...[...args.matchAll(/\.\.\.\s*([A-Za-z_]\w*)/g)].map((m) => m[1]),
        ].filter(Boolean);
        if (
          names.some((name) =>
            new RegExp(`\\b${name}\\b[\\s\\S]{0,4000}?${cfg.tenantColumn}`).test(source),
          )
        ) {
          continue;
        }
      }

      if (t.tenantPredicates.some((token) => statement.includes(token))) continue;

      // An UPDATE or DELETE without a tenant predicate can CHANGE another
      // workspace's data; a SELECT can only read it. Both are defects, but the
      // triage order follows the difference.
      const kind = /\.delete\(/.test(statement)
        ? "delete"
        : /\.update\(/.test(statement)
          ? "update"
          : writeMatch
            ? "write-without-tenant"
            : "select";

      violations.push({
        file: rel,
        line: lineIndex + 1,
        kind,
        subject: table,
        snippet: (lines[lineIndex] ?? "").trim().slice(0, 90),
      });
    }

    // -- Named RPCs ----------------------------------------------------------
    // Same shape of check, different thing carrying the tenant: an argument
    // rather than a predicate. Routing a read through an RPC otherwise moves it
    // out of the only shape this gate can see — and a jsonb-returning grouped
    // aggregate is exactly the read shape the row-ceiling gate cannot see either,
    // so two gates would each have a blind spot the other was meant to cover.
    for (const match of source.matchAll(/\.rpc\(\s*["'`]([a-z0-9_]+)["'`]\s*/g)) {
      const fn = match[1];
      const lineIndex = lineAt(match.index);
      const statement = statementAt(source, match.index);

      const exemptWindow = [attachedComment(lines, lineIndex), statement].join("\n");
      if (exemptWindow.includes(t.exemptMarker)) {
        exempted++;
        continue;
      }

      checked++;

      // `.rpc(` opens at the "(" four characters into the match.
      const open = source.indexOf("(", match.index);
      const args = balanced(source, open);
      if (t.rpcTenantArg.test(args)) continue;

      violations.push({
        file: rel,
        line: lineIndex + 1,
        kind: "rpc-without-tenant-arg",
        subject: fn,
        snippet: (lines[lineIndex] ?? "").trim().slice(0, 90),
        hint:
          `"${fn}" is called with no tenant argument. If it is genuinely ` +
          `cross-tenant, say so with a "${t.exemptMarker}" comment and the reason.`,
      });
    }
  }

  violations.sort(
    (a, b) =>
      (SEVERITY[a.kind] ?? 9) - (SEVERITY[b.kind] ?? 9) ||
      a.file.localeCompare(b.file) ||
      a.line - b.line,
  );

  return result({ name: NAME, checked, exempted, violations, notes });
}
