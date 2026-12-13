# @techweaveco/gates

Static checks for Next.js + Supabase applications, aimed at a specific family of bug:
**the kind that returns a plausible answer instead of an error.**

A missing tenant predicate on a service-role query does not fail — it returns another
tenant's rows. A read past PostgREST's `max_rows` does not fail — it returns the first
thousand and says nothing. Neither shows up in a test that asserts the shape of the
result. Both show up here.

**Engines shared, configuration per repo**, so a fix to a check reaches every
application instead of one repository.

## Use

```
npm i -D @techweaveco/gates
```

Add a `gates.config.mjs` at the repo root, then:

```
techweave-gates                  # every check
techweave-gates tenancy          # one by name
techweave-gates --help
```

Wire it into `package.json` as the repo's `gates` script, **and into CI**. Both — gates
that exist only locally are enforced by remembering to run them, which is not
enforcement.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | clean, or within a declared baseline |
| 1 | violations found |
| **2** | **could not check** |

The third one is the point. A gate that cannot run must never report success — the same
distinction an authenticated endpoint draws between 503 and 401, and between "not
checked" and "passed" in any conformance report. Collapsing them hides a
misconfiguration behind a green build.

## Configuration

`gates.config.mjs` — `.mjs` rather than JSON deliberately, because baselines and
allowlists need comments.

**Four kinds of collection, validated differently.** What matters is whether an entry
switches checking OFF or ON — an exclusion suppresses a finding and has to justify
itself; an inclusion adds coverage, and nobody needs permission to check more.

| Kind | Example | Validation |
|---|---|---|
| exclusion | `tenancy.tenantless` | reason **required**, and printed on failure |
| inclusion | `maxRows.largeTables` | names only; comment in the file |
| allowlist | `maxRows.pagedRpcs` | rationale **required**; failing its stated test is a defect, not debt |
| ratchet | `maxRows.baselines.*` | path → count; a count above fails, and **every count that can drop is reported on a clean run** |

The first version of this contract required a reason on every entry. An inclusion list
can run to ninety tables, and forcing one on each produces ninety copies of the same
sentence — worse than one group comment. A ratchet nobody lowers is a waiver with extra
steps, which is why the drops are reported rather than waited for.

## Checks

| Name | Refuses |
|---|---|
| `tenancy` | A query on tenant data with no tenant predicate, and an `.rpc()` with no tenant argument. A table named by an expression is resolved within its file where possible, and judged as tenant data where not. Where module reads go through a service-role client, RLS is bypassed by design — **the predicate is the isolation, and there is nothing beneath it.** |
| `maxrows` | A read that reaches PostgREST's row ceiling, in any of seven shapes. |

More in progress. See the repository's `Planning/` for the order.

### The seven shapes `maxrows` sees

There are seven rather than one because each of the last five was found slipping between
the ones before it.

| Shape | What it catches |
|---|---|
| `over` | an oversized `.limit()` asks for a number that cannot happen |
| `unbounded` | a read with no limit is short without the caller being told |
| `at` | a limit or range exactly AT the ceiling cannot be told apart from a clamp |
| `rpc` | a set-returning function taking an array returns a row per thing asked about, so its size is the caller's input |
| `unordered` | `.range()` with no `.order()` pages an unspecified order, so pages can repeat rows and skip others and still look right |
| `platform` | a table whose size is the TENANT COUNT, read across all of them — a scheduler stops seeing tenants past the ceiling |
| `grouped` | a grouped aggregate is still a read; aggregating in the database only removes the ceiling when the result is one row per group |

The ceiling is read from `supabase/config.toml`, not hardcoded, so the gate moves if the
project does. If it cannot be read the check reports **could not check** — a gate that
does not know the ceiling cannot judge a read against it.

## The one behaviour not to break

`tenancy.tenantless` is **verified against the migrations, not trusted**. A table that
later gains the tenant column would otherwise keep a blanket exemption, and every query
on it would silently stop being checked. A stale exemption fails the build, and prints
the reason that was recorded for it.

Two other checks derive their inputs the same way — the set-returning SQL functions, and
the grouped aggregates — for the same reason: a hand-kept list is a second copy of the
schema, and the copy is what goes stale. A wrong entry there would *remove* a finding,
which is the one failure mode a gate cannot report on itself.

## Tests

```
npm test
```

Every shape has a fixture it must flag, every "already bounded" escape has one it must
not, and the regressions that were once silent misses — numeric separators, comment
lines, digits in column names — have their own cases.

Each check is also validated by an **equivalence run** against the standalone script it
was extracted from: same tree, same findings, same counts, same exit code. That only
proves the extraction agrees with the original on a tree whose findings are already
known, which is why the negative tests exist — it proves nothing about whether either
can still catch a new one, and that is the gate's entire job.

**Pin the commit when transcribing a config from an existing repo.** An actively
developed source moves under you: line numbers can shift between two readings in one
sitting.
