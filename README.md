# techweave-packages

Public packages from [Techweave](https://techweave.co). Engines live here; each
consuming repository carries its own configuration, which is where anything specific to
an application belongs — this repository holds nothing that names one.

| Package | What it is |
|---|---|
| [`@techweaveco/gates`](packages/gates) | Static checks for Next.js + Supabase applications, aimed at the class of bug that returns a plausible answer instead of an error |
| [`@techweaveco/infra`](packages/infra) | Declare infrastructure per environment, then `plan` and `verify` it against reality — never apply |

## Releases

Publishing is a pushed tag (`gates-v1.2.3`), verified and released by CI over npm
trusted publishing — no token exists that can publish these packages. Each release
carries a provenance attestation linking the tarball to the commit and workflow that
built it.

## Contributing across the boundary

CI enforces two rules that exist because this repository is public and an npm unpublish
is close to one-way:

- the published file list is asserted exactly, so nothing ships by accident;
- file contents **and commit messages** are scanned for anything that identifies a
  private application or quantifies its defects. Keep the lesson, drop the forensics.
