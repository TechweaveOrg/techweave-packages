// Bracket-, comment- and string-aware source scanning.
//
// WHY THIS IS A SHARED MODULE. check-tenant-scoping.mjs and check-max-rows.mjs each
// carried their own copy of this scanner, and the second one's comment said so out
// loud: "The same scanner check-tenant-scoping.mjs uses, and for the same reason."
// Two copies of the code that decides where a statement ends is two places for a
// false PASS to appear, which is the one kind of mistake a gate must not make.
//
// A regex cannot do this job. A Supabase chain contains its own parentheses and
// braces, an insert payload contains semicolons, and a comment inside an
// `.update({ … })` block contains whatever somebody wrote. Every earlier version of
// these checks cut the statement at the first `;` and then reported what it could
// not see as missing.

/**
 * Walk `text` from `start` tracking bracket depth, skipping comments and string
 * literals, and stop where `stop(index, char, depth)` returns true.
 *
 * Returns the stopping index, or `text.length` if `stop` never fired.
 */
export function scan(text, start, stop) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    // A bracket or a semicolon inside a comment or a string is text, not syntax.
    if (ch === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      for (i++; i < text.length; i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === ch) break;
      }
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    if (stop(i, ch, depth)) return i;
  }
  return text.length;
}

/** The text inside the brackets that open at `openIndex`, brackets balanced. */
export function balanced(text, openIndex) {
  const close = scan(text, openIndex, (i, _ch, depth) => depth === 0 && i > openIndex);
  return text.slice(openIndex + 1, close);
}

/**
 * One whole statement starting at `start`: through to the `;` that closes it.
 *
 * The statement, not a fixed window. A 4000-character window reaches into the NEXT
 * statement, so a read followed by an unrelated `.insert(` was classified as a write
 * and skipped the predicate check — a false pass.
 *
 * THE TWO ORIGINAL SCRIPTS DIFFERED HERE, AND THE DIFFERENCE IS REAL — it is not a
 * typo to normalise away. `check-tenant-scoping.mjs` stopped on `depth === 0`;
 * `check-max-rows.mjs` stopped on `depth <= 0`.
 *
 * Depth goes NEGATIVE when the scan starts inside a bracket that was already open:
 * in `foo(db.from("x").select());` a scan from `.from(` sees `foo`'s closing paren
 * take it to -1 before the `;`. With `depth === 0` that semicolon does not stop the
 * scan and the statement runs on into the next one — which makes the read look like
 * it carries whatever the following statement carries, the permissive direction.
 * With `depth <= 0` it stops correctly.
 *
 * So `tolerateNegativeDepth: true` is the more correct behaviour, and the default is
 * the tenancy gate's, preserved exactly so the port is provably equivalent. Changing
 * the tenancy gate to match is a behaviour change that needs its own equivalence run,
 * not a tidy-up to fold into an extraction.
 */
export function statementAt(text, start, { tolerateNegativeDepth = false } = {}) {
  const stop = tolerateNegativeDepth
    ? (_i, ch, depth) => ch === ";" && depth <= 0
    : (_i, ch, depth) => ch === ";" && depth === 0;
  const end = scan(text, start, stop);
  return text.slice(start, Math.min(end + 1, text.length));
}

/**
 * The comment block attached to the code at `lineIndex`, however long.
 *
 * NOT A FIXED WINDOW, deliberately. An exemption is only as good as the REASON
 * written beside it, and a reason worth reading is often six or eight lines — a
 * two-line window once silently ignored a four-line explanation. So this walks up
 * over contiguous comment lines with no limit, tolerating a few lines of chain head
 * (`const x = await db` / `.schema("hub")`) in between, and stops at the first real
 * code line after the comment run has begun.
 */
export function attachedComment(lines, lineIndex, { codeAllowance = 3 } = {}) {
  const collected = [];
  let allowance = codeAllowance;
  let inComments = false;
  for (let i = lineIndex - 1; i >= 0; i--) {
    const text = lines[i].trim();
    const isComment =
      text.startsWith("//") || text.startsWith("*") || text.startsWith("/*");
    if (isComment) {
      inComments = true;
      collected.push(text);
      continue;
    }
    if (inComments) break;
    if (text === "" || allowance-- > 0) continue;
    break;
  }
  return collected.join("\n");
}

/**
 * A precomputed character-offset -> line-number lookup for one source file.
 *
 * The original checks computed this as `source.slice(0, index).split("\n").length`
 * per match, which re-walks the file for every hit. Same answer, but O(n) each
 * time; on the largest files with the most matches that dominated the run. Built
 * once, binary-searched per lookup.
 *
 * Returns a function: offset -> zero-based line index.
 */
export function lineIndexer(source) {
  const starts = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "\n") starts.push(i + 1);
  }
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
}
