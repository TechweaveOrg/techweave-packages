// Refuses a commit message that identifies a private application or quantifies its
// defects — the same rule the packaging test applies to published files, applied to
// history.
//
// WHY HISTORY GETS ITS OWN GATE. This repository is public, so its log is as public
// as its files. The package was originally split out of a private repository precisely
// because the history there could not come with it: the commit messages named the
// application the checks were extracted from and carried its equivalence counts.
// The files were gated from day one; the messages were the gap, found by looking
// rather than by being bitten. This closes it for every commit made HERE.
//
// Usage: node scripts/check-commit-messages.mjs <rev-range>
//   e.g. node scripts/check-commit-messages.mjs origin/main..HEAD
// Exit: 0 clean, 1 a message matched, 2 could not check.

import { execFileSync } from "node:child_process";

// Kept in step with DENY in packages/gates/test/packaging.test.mjs. Duplicated rather
// than imported: this script must run before dependencies exist and must not couple
// CI plumbing to a package's test internals.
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

const range = process.argv[2];
if (!range) {
  console.error("check-commit-messages: no rev range given — cannot check.");
  process.exitCode = 2;
} else {
  let raw;
  try {
    raw = execFileSync(
      "git",
      ["log", "--format=%H%x00%s%n%b%x01", range],
      { encoding: "utf8" },
    );
  } catch (error) {
    console.error(`check-commit-messages: git log failed for "${range}": ${error.message}`);
    process.exitCode = 2;
    raw = null;
  }

  if (raw !== null) {
    const offences = [];
    for (const chunk of raw.split("\x01")) {
      if (!chunk.trim()) continue;
      const [sha, message] = chunk.split("\x00");
      for (const pattern of DENY) {
        const hit = pattern.exec(message ?? "");
        if (hit) offences.push(`  ${sha.trim().slice(0, 9)}  matched ${pattern} — "${hit[0]}"`);
      }
    }
    if (offences.length === 0) {
      const count = raw.split("\x01").filter((c) => c.trim()).length;
      console.log(`check-commit-messages: ${count} message(s) in ${range}, clean.`);
    } else {
      console.error(`check-commit-messages: ${offences.length} offence(s) in ${range}\n`);
      for (const o of offences) console.error(o);
      console.error(
        `\nThis log is public. Keep the lesson, drop the forensics — say what class of\n` +
          `thing broke and why the fix is shaped as it is, without naming a private\n` +
          `application or publishing its counts. Amend the message and force-push the\n` +
          `BRANCH (main itself blocks force pushes, which is why this runs on PRs).`,
      );
      process.exitCode = 1;
    }
  }
}
