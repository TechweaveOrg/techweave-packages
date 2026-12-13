# Changelog

## 0.3.0

The tenancy gate sees a table named by an expression. **Upgrading can fail a build that
passed on 0.2.0** — each new failure is a query the gate could not see before.

- **`.from(<expression>)` is a site.** `.from(TABLE)`, `.from(TABLE[kind])`,
  `.from(isA ? "a" : "b")` and `.from(row.table)` were not counted at all: removing one's
  tenant predicate left the gate green and its site count unchanged. The expression is
  resolved within the file where it can be (a name bound once to a literal, a lookup into an
  object of literals, a ternary of two literals) and judged as those tables would be, so a
  tenantless table still passes. One that cannot be resolved is judged as tenant data: it
  needs a tenant predicate, a tenant-carrying payload, or an exemption marker with its
  reason. Class conversions (`Array.from`, `Buffer.from`, any capitalised receiver) and
  storage buckets are not queries.
- **A chain inside a wrapper ends at its own bracket.** `selectAll(() => db.from("t")…)`
  used to scan on past the wrapper and take a LATER statement's tenant predicate as its own,
  a false pass. The tenancy gate now uses `statementAt`'s `tolerateNegativeDepth`, as the
  row-ceiling gate already did.
- **An exemption reason is read from the whole comment block above a query**, as it already
  was for an `.rpc()`, not only the five lines above. A long reason was previously found only
  because of the over-long scan above.

## 0.2.0

Two things the second adopter needed, both `maxrows` config:

- **`pagedHelpers`** (default `["selectAll"]`): the names of the repo's own paging
  helpers, whose builders exempt the reads inside them. Hardcoding one name flagged
  every correctly paged read in a repo whose helpers were called `fetchAll`/`pageAll`
  — and a rule that cries wolf on correct code is a rule people route around.
- **`ceiling` + `ceilingReason`**: a declared row ceiling for repos that manage the
  hosted project's settings without a local supabase config file. The reason is
  required and must say how the value was verified — a declared ceiling is a claim,
  and claims carry evidence. If a config file exists too, the two must agree:
  disagreement is a violation, not a preference.

## 0.1.1

No code change. The package moves to its own public repository
(`TechweaveOrg/techweave-packages`), which is what turns **provenance** on: npm attaches
an attestation only when the source repository is public, so from this release the
tarball carries a verifiable link to the commit and workflow that built it. The history
starts fresh here deliberately — the private repository's commit messages carried the
extraction's forensics, and a public log is as public as its files. CI now applies the
same denylist to commit messages that the packaging test applies to shipped files.

## 0.1.0

First release. Six static checks for Next.js + Supabase applications, aimed at the class
of bug that returns a plausible answer instead of an error.

- **`tenancy`** — a query on tenant data with no tenant predicate, and an `.rpc()` with no
  tenant argument. Where module reads go through a service-role client, RLS is bypassed by
  design and the predicate is the only isolation there is. The exemption list is verified
  against the migrations on every run, so a table that later gains the tenant column
  cannot keep a stale blanket exemption.
- **`maxrows`** — a read that reaches PostgREST's row ceiling, in seven shapes: an
  oversized limit, an unbounded read, a limit or range exactly at the ceiling, an
  array-taking set-returning function called without chunking, `.range()` with no
  `.order()`, a table whose size is the tenant count read across all of them, and a
  grouped aggregate that bounds nothing. The ceiling is read from `supabase/config.toml`
  rather than hardcoded.
- **`platform`** — a read of platform-telemetry data that does not call the superadmin
  guard. Keyed on the data rather than the directory, because a directory rule protects
  the file that renders and not the file that reads.
- **`boundaries`** — a module importing another module, or platform code importing into
  one outside a declared mount point. Dynamic `import()` and `export … from` count as
  edges, because each is a build-time edge.
- **`schema`** — a change to a shared schema that can break code it does not touch,
  without an acknowledgement that names what was checked.
- **`design`** — a raw palette colour or arbitrary hex class where a design token belongs.

Supporting machinery:

- A per-repo `gates.config.mjs` with four kinds of collection, validated differently:
  exclusions and allowlists require a reason and print it on failure; inclusions take
  names only; ratchets take a path and a count, and every count that can drop is
  reported on a clean run.
- Three exit codes, the third of which is the point: `0` clean, `1` violations,
  `2` **could not check**. A gate that cannot run never reports success.
- Shared engines — a bracket-, comment- and string-aware source scanner, a file walker
  that treats a missing search root as a failure rather than an empty result, and
  migration readers that derive protected sets from the schema instead of trusting a
  hand-kept list.

Every check was extracted from a standalone script and validated by an equivalence run
against the repository it came from: same tree, same findings, same counts, same exit
code. Because that only proves agreement on a tree whose findings are already known,
each shape a check must refuse also has a fixture it must refuse.

Published through CI over OIDC trusted publishing, so no credential exists that could
publish this package — nothing to rotate, and nothing that can bypass two-factor
authentication. A provenance attestation is not attached: npm accepts one only from a
public source repository, and this is built from a private one.
