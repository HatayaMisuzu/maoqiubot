# Upstream review — 2026-12-04

The package uses no third party runtime. These are separately deployed choices for a future authenticated worker, not bundled dependencies or a security certification.

| Candidate | Metadata checked | Maintenance / security evidence | License / platform limits |
| --- | --- | --- | --- |
| ImapFlow | npm `2.12.2`, Node `>=20`; GitHub not archived, last push `2026-12-02T13:10:39Z` | GitHub advisories: GHSA-g78f-3cr8-fhw5 affects `<=2.11.0`, patched in `2.12.0`; GHSA-q347-wc7v-rfx2 affects `<=2.5.8`, patched in `2.5.9`. Pin at least the reviewed `2.12.2` and recheck before deployment. | README and npm report MIT. Node-based; no Windows real-account test was run. |
| Nodemailer | npm `10.6.3`, Node `>=20`; GitHub not archived, last push `2026-12-03T14:27:04Z` | GitHub advisories include recent GHSA-w5r8-mmxv-957g affecting `3.0.0..10.6.2`, patched in `10.6.3`; earlier address parser, TLS/DNS, attachment/file/URL access, and SMTP DoS advisories are also published. Do not use an older unlocked version. | README and npm report MIT-0. Node-based SMTP is a candidate for Windows, but sendmail transport and provider behavior require separate tests. |
| python-caldav | release `v3.7.0` (`2026-10-29`), not archived, last push `2026-12-03T21:50:33Z` | Repository metadata read. Dependencies and advisory graph were not installed/scanned because this package does not use Python. | GitHub reports Apache-2.0. Future worker must preserve license/NOTICE obligations when redistributed. Windows interoperability unverified. |
| vdirsyncer | not archived, last push `2026-11-08T05:17:05Z` | Optional reference only; no version or dependency graph selected. | GitHub license classifier is `NOASSERTION`; the actual LICENSE begins with redistribution conditions. Do not infer an SPDX identifier or redistribute until the full terms are reviewed. Windows use unverified. |

Commands used: `agent-reach github read` for ImapFlow and Nodemailer README/metadata; `npm view <package> version license engines --json`; `gh api repos/<owner>/<repo>/security-advisories` including vulnerable ranges and patched versions; `gh api` repository/release/license metadata for DAV candidates. These were public, read-only checks. No account credential was used in package code or reports.

Provider OAuth scopes and API behavior must be checked against current official documentation while configuring an actual account. This package deliberately provides no guessed executable MCP profile. The review worksheet preserves account separation without claiming provider compatibility.
