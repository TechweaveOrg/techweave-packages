// Fails the build on a raw palette colour class in application code.
//
// WHY THIS EXISTS. A design system defines status tokens — success / warning / info /
// destructive, each with a foreground and a tint — precisely so that "attention" looks
// the same on every page. Without a rule, an application accumulates hundreds of raw
// palette classes rendering the same semantic state at three different shades
// depending on which file you are in. A rule beats remembering.
//
// THE RULE: application code colours things with design tokens — never with the raw
// Tailwind palette (`text-amber-700`, `bg-emerald-500`) and never with an arbitrary hex
// class (`bg-[#E7F2EA]`). Greys included: where a brand's neutrals are tinted tokens,
// `slate` is just as wrong as `amber`.
//
// THE BASELINE IS A RATCHET, NOT A WAIVER. Existing debt is listed per file and
// migrates to zero; a count above baseline fails. When a file's count drops, the run
// says so. A NEW raw colour is a defect, not debt.

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { walkAll } from "../core/walk.mjs";
import { searchDirsFor } from "../config.mjs";
import { result, againstRatchet } from "../core/report.mjs";

export const NAME = "design";

function patterns({ families, utilities }) {
  const fam = families.join("|");
  const util = utilities.join("|");
  return [
    // A palette class: optional variant prefixes, a colour-bearing utility, a family,
    // a numeric shade. `text-amber-700`, `dark:bg-emerald-500/20`. The leading
    // boundary keeps `text-warning-bg` and suffixed identifiers out.
    new RegExp(
      `(?:^|[\\s"'\`])((?:[a-z-]+:)*(?:${util})-(?:${fam})-[0-9]{2,3}(?:/[0-9]{1,3})?)`,
      "g",
    ),
    // An arbitrary-value colour class carrying a hex: the same drift with the serial
    // numbers filed off.
    new RegExp(`(?:^|[\\s"'\`])((?:[a-z-]+:)*(?:${util})-\\[#[0-9a-fA-F]{3,8}\\])`, "g"),
  ];
}

/** Every raw colour class in the tree, before the ratchet is applied. */
export function findRawColours(root, cfg) {
  const d = cfg.design;
  const res = patterns(d);
  const files = walkAll(root, searchDirsFor(cfg, NAME), {
    skip: new Set(cfg.skipDirs),
    extensions: cfg.extensions,
    includeTests: true,
  });
  const findings = [];
  for (const absolute of files) {
    const text = readFileSync(absolute, "utf8");
    const path = relative(root, absolute).split("\\").join("/");
    text.split("\n").forEach((line, i) => {
      const trimmed = line.trim();
      // A comment discussing a colour is documentation, not a rendered class.
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      for (const re of res) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(line)) !== null) {
          findings.push({
            file: path,
            line: i + 1,
            kind: "raw-colour",
            subject: m[1],
            snippet: trimmed.slice(0, 100),
          });
        }
      }
    });
  }
  return { findings, fileCount: files.length };
}

/**
 * The baseline a clean tree would declare, for lowering the ratchet.
 *
 * A live consumer of the ratchet: without a way to regenerate it, lowering an entry
 * means counting by hand, which nobody does, and the ratchet stops moving.
 */
export function emitBaseline(root, cfg) {
  const { findings } = findRawColours(root, cfg);
  const byFile = new Map();
  for (const f of findings) byFile.set(f.file, (byFile.get(f.file) ?? 0) + 1);
  return [...byFile.entries()].sort(([a], [b]) => a.localeCompare(b));
}

export async function run(root, cfg) {
  let found;
  try {
    found = findRawColours(root, cfg);
  } catch (error) {
    return result({ name: NAME, cannotCheck: error.message });
  }

  const { above, debt, improved } = againstRatchet(found.findings, {
    "raw-colour": cfg.design.baseline,
  });

  return result({
    name: NAME,
    checked: found.fileCount,
    violations: above.map((f) => ({
      ...f,
      hint:
        "colour comes from the design tokens, never the raw palette. If no token " +
        "fits, the design system is missing one — add it there rather than reaching " +
        "for a palette class",
    })),
    debt,
    improved,
    summary: debt > 0 ? `${debt} baselined, migrating to zero` : null,
  });
}
