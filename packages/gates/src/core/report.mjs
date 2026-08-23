// The shared reporting and exit contract for every gate.
//
// THREE EXIT CODES, AND THE THIRD IS THE POINT:
//
//   0  clean, or within a declared baseline
//   1  violations found
//   2  COULD NOT CHECK
//
// A gate that cannot run must never report success. It is the same distinction an
// authenticated endpoint draws between 503 (secret unset) and 401 (secret wrong), and
// between "not checked" and "passed" in any conformance report — collapsing them hides
// a misconfiguration behind a green build. One of the checks these engines came from
// had no exit-2 path at all, so a renamed search root read as a pass.
//
// SETS process.exitCode RATHER THAN CALLING process.exit(). Exiting while stdout is
// still flushing aborts on Windows with a libuv assertion, which would replace a
// clean "1" with a crash — and a crash is indistinguishable from a tooling fault.

export const EXIT = { CLEAN: 0, VIOLATIONS: 1, CANNOT_CHECK: 2 };

/**
 * A gate result. `cannotCheck` outranks `violations`: if the scan could not see the
 * whole tree, the violation count is not a finding, it is a lower bound.
 */
export function result({
  name,
  checked = 0,
  exempted = 0,
  violations = [],
  cannotCheck = null,
  notes = [],
  debt = 0,
  improved = [],
  summary = null,
}) {
  return { name, checked, exempted, violations, cannotCheck, notes, debt, improved, summary };
}

/**
 * Compare findings against a ratchet, per kind.
 *
 * Returns the findings ABOVE baseline (which fail the build), how many were absorbed
 * as known debt, and — the part that matters for a ratchet actually ratcheting —
 * every baseline entry whose count can now be lowered.
 *
 * A ratchet nobody lowers is a waiver with extra steps, so the drops are reported on
 * a clean run rather than only on a failing one.
 */
export function againstRatchet(findings, baselines) {
  const above = [];
  const improved = [];
  for (const [kind, baseline] of Object.entries(baselines)) {
    const byPath = new Map();
    for (const f of findings.filter((x) => x.kind === kind)) {
      byPath.set(f.file, [...(byPath.get(f.file) ?? []), f]);
    }
    for (const [path, list] of byPath) {
      const allowed = baseline.get(path) ?? 0;
      if (list.length > allowed) above.push(...list.slice(allowed));
    }
    for (const [path, allowed] of baseline) {
      const now = (byPath.get(path) ?? []).length;
      if (now < allowed) improved.push({ kind, path, now, allowed });
    }
  }
  return { above, debt: findings.length - above.length, improved };
}

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Print one gate's result and set the process exit code.
 *
 * Never lowers an exit code already set by an earlier gate, so a runner can call
 * this per check and the worst outcome survives.
 */
export function report(res, { log = console.log, error = console.error } = {}) {
  if (res.cannotCheck) {
    error(`✗ ${res.name}: COULD NOT CHECK — ${res.cannotCheck}`);
    error("  This is not a pass. Resolve the cause or state that you did not run it.");
    raise(EXIT.CANNOT_CHECK);
    return EXIT.CANNOT_CHECK;
  }

  for (const note of res.notes) log(`  ${note}`);

  if (res.violations.length === 0) {
    const bits = [`${plural(res.checked, "site")} checked`];
    if (res.exempted) bits.push(`${plural(res.exempted, "exemption")}`);
    if (res.debt) bits.push(`${res.debt} baselined`);
    log(`✓ ${res.name}: ${bits.join(", ")}`);
    if (res.summary) log(`  ${res.summary}`);
    // Reported on a CLEAN run, deliberately. A ratchet nobody lowers is a waiver
    // with extra steps, so the run that could tighten it is the run that says so.
    for (const i of res.improved) {
      log(
        `  baseline can drop [${i.kind}]: ${i.path} now has ${i.now}, ` +
          `baseline says ${i.allowed}`,
      );
    }
    return EXIT.CLEAN;
  }

  error(
    `✗ ${res.name}: ${plural(res.violations.length, "violation")} in ` +
      `${plural(res.checked, "site")} checked`,
  );
  for (const v of res.violations) {
    const where = `${v.file}:${v.line}`;
    const what = [v.kind, v.subject].filter(Boolean).join(" ");
    error(`    ${where}  ${what}`);
    if (v.snippet) error(`      ${v.snippet}`);
    if (v.hint) error(`      → ${v.hint}`);
  }
  raise(EXIT.VIOLATIONS);
  return EXIT.VIOLATIONS;
}

/** Raise the process exit code, never lower it. */
export function raise(code) {
  const current = process.exitCode ?? EXIT.CLEAN;
  if (code > current) process.exitCode = code;
}
