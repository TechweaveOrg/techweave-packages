# @techweaveco/infra

Declare an application's infrastructure per environment, then compare the declaration
against reality. **There is no apply** — this package never creates or mutates a
resource, by design: creation stays a human act, and this tool's job is to make the
mismatch visible before it is an incident.

## Use

```
npm i -D @techweaveco/infra
```

Add an `infra.config.mjs` at the repository root, then:

```
techweave-infra plan      # declared vs actual, narrated; exits 0 unless a source is unreadable
techweave-infra verify    # exits 1 on drift, 2 when a source could not be checked
```

`verify` belongs after every deploy and in CI. `plan` is for humans deciding what to
change.

## The manifest

```js
export default {
  environments: {
    production: {
      url: "https://app.example.com",
      vercel: { team: "my-team", project: "my-app", region: "syd1", nodeVersion: "22.x" },
      supabase: {
        maxRows: 1000,
        schemas: ["public", "core"],
        // siteUrl defaults to `url` — which is what catches the clone trap: a config
        // whose auth site_url points at production makes every clone of this
        // environment authenticate against production.
      },
      env: {
        required: ["APP_ENCRYPTION_KEY", "POSTURE_READ_TOKEN"],
        public: ["NEXT_PUBLIC_SUPABASE_URL"],
        neverPublic: ["SUPABASE_SERVICE_ROLE_KEY"],
      },
    },
  },
};
```

Env vars are declared **by name and class, never by value** — the manifest asserts that
a variable exists, so it is always safe to commit. `neverPublic` names the variables
whose appearance behind a `NEXT_PUBLIC_` prefix is a leak by definition: the prefix
*means* published to the browser bundle.

## Sources

| Source | Reads | Catches |
|---|---|---|
| `local` | `supabase/config.toml` | a row ceiling the file and the manifest disagree on; a schema missing from `[api].schemas` (migrations push without config); an auth `site_url` pointing at the wrong environment |
| `vercel` | the Vercel API, **GETs only**, token from `VERCEL_TOKEN` | region drift; node version drift; a required env var missing; a server-only name published behind `NEXT_PUBLIC_` |
| `live` | the deployed application, anonymously | a version endpoint that is missing or swallowed by fail-closed middleware; a posture endpoint that is missing — or worse, **answering anonymous requests** |

A source that cannot be read is reported as **could not check** and fails `verify` with
exit 2 — never silently passed. A revoked token must not turn into a year of unverified
region settings.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | in sync (or a plan that ran to completion) |
| 1 | drift |
| **2** | **could not check** |
