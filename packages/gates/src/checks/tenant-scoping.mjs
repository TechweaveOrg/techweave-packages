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

    /**
     * One query site: exempt, scoped, or a violation. The same rule for a table
     * named by a literal and one named by an expression, so the two can never drift.
     */
    const judge = (index, subject, hint) => {
      const lineIndex = lineAt(index);
      // `tolerateNegativeDepth` since 0.3.0: a chain inside a wrapper —
      // `selectAll(() => db.from(x)…)`, `foo(db.from(x)…)` — now ends at its own
      // closing bracket. Before, the scan ran on into the following statements and
      // took any tenant predicate it met there as this query's.
      const statement = statementAt(source, index, { tolerateNegativeDepth: true });

      // The marker may sit ABOVE the .from() or anywhere INSIDE the chained call:
      // a reason is often written next to the .select() it explains, which is
      // below the .from(). Look at both. Above means the whole comment block, as
      // for an rpc: a reason worth reading runs past five lines, and until the
      // statement stopped at its own bracket a long one was only found because the
      // scan ran on into the code after it.
      const exemptWindow = [
        lines.slice(Math.max(0, lineIndex - 5), lineIndex + 1).join("\n"),
        attachedComment(lines, lineIndex),
        statement,
      ].join("\n");
      if (exemptWindow.includes(t.exemptMarker)) {
        exempted++;
        return;
      }

      checked++;

      // A WRITE carries its tenant in the ROW, not in a predicate. Requiring an
      // .eq() on an insert would be asking for something meaningless.
      const writeMatch = /\.(insert|upsert)\(/.exec(statement);
      if (writeMatch) {
        const args = balanced(statement, writeMatch.index + writeMatch[0].length - 1);
        if (args.includes(cfg.tenantColumn)) return;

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
          return;
        }
      }

      if (t.tenantPredicates.some((token) => statement.includes(token))) return;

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
        subject,
        snippet: (lines[lineIndex] ?? "").trim().slice(0, 90),
        ...(hint ? { hint } : {}),
      });
    };

    // -- Table reads and writes ---------------------------------------------
    for (const match of source.matchAll(/\.from\(\s*["'`]([a-z0-9_]+)["'`]\s*\)/g)) {
      const table = match[1];
      if (tenantless.has(table) || notTenantData.has(table)) continue;
      judge(match.index, table);
    }

    // -- Tables named by an expression --------------------------------------
    // `.from(TABLE)`, `.from(TABLE[kind])`, `.from(isFamily ? "a" : "b")`,
    // `.from(row.table)`. Until 0.3.0 none of these was a site at all: removing
    // the predicate from one left the gate green and its count unchanged. A
    // computed table name is how one function serves two owners, which is the
    // code most often lifted and reshaped, so the blind spot grew in exactly the
    // changes that most needed the gate.
    //
    // What the expression resolves to IN THIS FILE is judged as a literal would
    // be: a tenantless table passes, any other must carry its tenant. What does
    // not resolve is judged as a tenant table, the safe direction: it needs a
    // predicate, a tenant-carrying payload, or an exemption marker that says why.
    for (const match of source.matchAll(/\.from\(\s*(?!["'`\s)])/g)) {
      const site = nonLiteralSite(source, match.index);
      if (!site) continue;
      const tables = resolveTables(site.expr, source);
      if (tables && tables.every((x) => tenantless.has(x) || notTenantData.has(x))) continue;
      judge(
        match.index,
        tables ? tables.join(" | ") : site.expr,
        tables
          ? undefined
          : `the table is \`${site.expr}\`, which the gate cannot resolve to a name, so it is ` +
              `judged as tenant data. Add the tenant predicate, or a "${t.exemptMarker}" ` +
              `comment saying why this query has no single tenant.`,
      );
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

/**
 * A `.from(<expression>)` that is a query, or null. Two other things share the
 * spelling and are skipped by their receiver: a class's static conversion
 * (`Array.from(x)`, `...Array.from(x)`, `Buffer.from(s)`: any capitalised
 * receiver) and a storage bucket (`….storage.from(bucket)`, `storage.from(bucket)`). Deliberately nothing else: every other
 * receiver counts, including a client whose schema was bound earlier, which a
 * rule keyed on a nearby `.schema(` call could not see.
 */
export function nonLiteralSite(source, index) {
  const lineStart = source.lastIndexOf("\n", index) + 1;
  const prefix = source.slice(lineStart, index);
  const lead = prefix.trimStart();
  if (lead.startsWith("//") || lead.startsWith("*") || lead.startsWith("/*") || prefix.includes("//")) {
    return null;
  }
  const before = source.slice(Math.max(0, index - 120), index).trimEnd();
  if (/(?:^|[^\w$])[A-Z][\w$]*$/.test(before)) return null;
  // A storage client, reached as `.storage` or held in a variable of that name.
  if (/(?:^|[^\w$])storage$|\.storage$/.test(before)) return null;
  const open = source.indexOf("(", index);
  const expr = balanced(source, open).trim().replace(/\s+/g, " ");
  return expr ? { expr } : null;
}

/**
 * The table names an expression can take, read from the same file, or null when
 * the gate cannot know. Three shapes resolve, and only when every value is a
 * literal: a ternary of two literals, an identifier bound once to a literal, and
 * a lookup `NAME[key]` into an object bound once whose every value is a literal.
 * Anything else — a parameter, a property, a value built at run time, a name
 * bound twice — is unknown, and unknown is judged as tenant data.
 */
export function resolveTables(expr, source) {
  const NAME = /^[A-Za-z_$][\w$]*$/;
  const ternary = /^[^"'`]*\?\s*(["'`])([a-z0-9_]+)\1\s*:\s*(["'`])([a-z0-9_]+)\3$/.exec(expr);
  if (ternary) return [ternary[2], ternary[4]];

  const bindings = (name) =>
    [...source.matchAll(new RegExp(`(?:const|let|var)\\s+${name}\\b(?:\\s*:[^=]+)?\\s*=\\s*`, "g"))].map(
      (m) => m.index + m[0].length,
    );

  if (NAME.test(expr)) {
    const at = bindings(expr);
    if (at.length !== 1) return null;
    const literal = /^(["'`])([a-z0-9_]+)\1/.exec(source.slice(at[0], at[0] + 80));
    return literal ? [literal[2]] : null;
  }

  const lookup = /^([A-Za-z_$][\w$]*)\[[^\]]+\]$/.exec(expr);
  if (lookup) {
    const at = bindings(lookup[1]);
    if (at.length !== 1 || source[at[0]] !== "{") return null;
    const body = balanced(source, at[0]);
    const entries = body.split(",").map((e) => e.trim()).filter(Boolean);
    const values = entries.map(
      (e) => /^(?:[\w$]+|["'`][^"'`]+["'`])\s*:\s*(["'`])([a-z0-9_]+)\1$/.exec(e)?.[2] ?? null,
    );
    if (values.length === 0 || values.some((v) => v === null)) return null;
    return [...new Set(values)];
  }

  return null;
}
