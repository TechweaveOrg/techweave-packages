// The three-code exit contract, shared in shape with @techweaveco/gates.
//
//   0  in sync, or a plan that ran to completion
//   1  drift found
//   2  COULD NOT CHECK
//
// The third one is the point. A verifier that cannot reach a source must never report
// "in sync" — that is how a revoked token turns into a year of unverified region
// settings. Collapsing "not checked" into "passed" hides a misconfiguration behind a
// green build.
//
// DUPLICATED from @techweaveco/gates rather than imported, deliberately: both packages
// are zero-dependency, and that property is worth more than sixty shared lines. A
// static checker that pulls in a dependency tree is a supply-chain surface bolted to
// the thing meant to reduce one — and so is an infrastructure verifier.
//
// Sets process.exitCode rather than calling process.exit(): exiting while stdout is
// still flushing aborts on Windows with a libuv assertion.

export const EXIT = { CLEAN: 0, DRIFT: 1, CANNOT_CHECK: 2 };

/** Raise the process exit code, never lower it. */
export function raise(code) {
  const current = process.exitCode ?? EXIT.CLEAN;
  if (code > current) process.exitCode = code;
}

/**
 * One source's outcome: facts it compared, drift it found, and — separately — what it
 * could not check and why. `skipped` is not failure and not success; it is the list
 * that keeps a partial run honest.
 */
export function outcome({ source, checked = [], drift = [], skipped = [] }) {
  return { source, checked, drift, skipped };
}

/** A single point of drift: where reality disagrees with the manifest. */
export function driftItem(field, declared, actual, hint = null) {
  return { field, declared, actual, hint };
}

const show = (v) => (v === undefined || v === null ? "(unset)" : JSON.stringify(v));

/**
 * Print outcomes and set the exit code. `mode` changes only severity: `plan` narrates
 * and exits clean on drift (it exists to show the diff), `verify` fails on it. Both
 * treat an unreachable source as CANNOT_CHECK — a plan over sources it could not read
 * is not a plan.
 */
export function report(outcomes, { mode = "verify", log = console.log, error = console.error } = {}) {
  let drift = 0;
  let skipped = 0;

  for (const o of outcomes) {
    if (o.drift.length === 0 && o.skipped.length === 0) {
      log(`✓ ${o.source}: ${o.checked.length} fact(s) match`);
    }
    for (const d of o.drift) {
      drift += 1;
      const line = `${o.source}: ${d.field} — declared ${show(d.declared)}, actual ${show(d.actual)}`;
      if (mode === "verify") error(`✗ ${line}`);
      else log(`Δ ${line}`);
      if (d.hint) (mode === "verify" ? error : log)(`    → ${d.hint}`);
    }
    for (const s of o.skipped) {
      skipped += 1;
      error(`? ${o.source}: COULD NOT CHECK ${s.field} — ${s.reason}`);
    }
  }

  if (skipped > 0) {
    error(`\n${skipped} fact(s) not checked. They are neither passing nor failing.`);
    raise(EXIT.CANNOT_CHECK);
  }
  if (drift > 0 && mode === "verify") raise(EXIT.DRIFT);
  if (drift > 0 && mode === "plan") {
    log(`\n${drift} difference(s). plan never mutates anything — apply changes by hand, then re-verify.`);
  }
  return process.exitCode ?? EXIT.CLEAN;
}
