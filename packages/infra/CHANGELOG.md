# Changelog

## 0.1.1

No code change. The first release published by CI over OIDC trusted publishing, with a
provenance attestation. 0.1.0 was the hand-published bootstrap that existed only to
create the package so npm would expose its trusted-publisher settings — npm never
allows a version number to be reused, so the first real release is 0.1.1 rather than a
republished 0.1.0.

## 0.1.0

First release. Declare per-environment infrastructure in an `infra.config.mjs`, then
`plan` (show declared vs actual) or `verify` (fail on drift) against three sources:

- **local** — the repository's supabase config: the row ceiling, the `[api].schemas`
  list, and the auth `site_url`, whose reference defaults to the environment's own URL
  so a config that authenticates one environment against another is caught without
  anyone declaring anything.
- **vercel** — the Vercel API, GETs only, token from `VERCEL_TOKEN`: project region,
  node version, and env vars by **name and class only** — decryption is never
  requested, so values cannot arrive even by accident. A server-only name published
  behind a `NEXT_PUBLIC_` prefix is reported as the leak it is.
- **live** — the deployed application, probed anonymously: the version endpoint must
  answer, and the posture endpoint must exist *and refuse anonymous requests* — a 404
  and a 200 are both failures, in opposite directions.

There is deliberately no `apply`. Creation and mutation stay human acts; this package
makes the mismatch visible, a person changes it, and `verify` confirms.

Exit contract shared with `@techweaveco/gates`: 0 in sync, 1 drift, **2 could not
check** — a verifier that cannot reach a source never reports "in sync".
