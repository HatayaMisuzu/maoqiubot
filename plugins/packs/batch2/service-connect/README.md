# Service Connect

Candidate package for Maoqiu Plugin SDK `hostApi: 1`. It does not install an MCP server or make live API calls by itself.

## Delivery status

| Status | Module | Delivered behavior |
| --- | --- | --- |
| A | OpenAPI operation converter | Importable plugin tool that converts a supplied OpenAPI 3.0/3.1 JSON document and one `operationId` into a reviewable declarative `httpTools` draft. It does not fetch a description file or call the resulting API. |
| B | Service connection Skill | Gives the host's owner a bounded workflow for reviewing a generated draft and using an already configured MCP/declarative API connection. |
| C | DNS and endpoint diagnostic adapter | Standalone Node module with exact URL allowlisting, DNS result checks, bounded GET health requests, cancellation, redirect rejection, and TLS status collection. It is not registered as an SDK tool because SDK v1 does not offer an authorized network connector service to it. |

## A module limits

The converter accepts JSON only, OpenAPI 3.0.x or 3.1.x, and one operation at a time. It supports path and scalar query parameters, a flat `application/json` object body, simple local `$ref` references, and HTTP Bearer tokens referenced by environment variable name. It rejects header/cookie mappings, arrays, nested request bodies, composition or unsupported top-level body constraints, OAuth refresh, external references, multiple/alternative security schemes, and non-HTTPS base URLs. Server selection follows OpenAPI's operation > path > document order unless the caller explicitly supplies a reviewed `baseUrl`. The output has only declarative `httpTools` fields supported by the audited host contract.

The host applies its own URL and DNS checks, blocks redirects, limits response size, obtains a key from `MAOQIU_PLUGIN_KEY_*`, and marks non-GET operations for confirmation. Generated drafts still require review and host configuration. The converter does not prove that an OpenAPI document is accurate or that the service is safe.

The host exposes `httpTools` fields for a fixed endpoint and method, path/query/body mapping, `outputPath`, an environment key reference, time/size limits, and an explicit `privateLan` flag. It has no declarative pagination, retry policy, general header mapping, or response-schema validation. Do not set `privateLan` as a workaround for missing authorization; configure a specific private service through the owner-controlled host path.

## C diagnostic adapter

`src/diagnostics.js` is independent backend source. Each call needs an exact `allowedUrls` list. It supports GET only, does not forward credentials, refuses redirects, pins the checked DNS addresses for the request, applies a timeout and byte cap, and returns status/size/TLS metadata without response body contents. It blocks the known metadata hostnames `metadata`, `metadata.google.internal`, and `instance-data`, plus addresses `169.254.169.254`, `169.254.170.2`, `169.254.0.23`, `100.100.100.200`, and `fd00:ec2::254`, including DNS aliases to those addresses. This explicit list is not a complete metadata defense for every cloud provider. Other private and HTTP targets require an explicit `allowPrivateNetwork: true` in addition to the exact URL allowlist.

This adapter remains C because `ToolContext` has no general authorized DNS/TLS/HTTP connector, destination policy callback, or secret proxy. Do not register it as a plugin tool until the host supplies those contracts. The included test covers DNS against the machine's real localhost resolver and an actual temporary HTTP server bound to loopback; it does not establish public DNS or external TLS connectivity.

## Compatibility and dependencies

- Host API: `1`; manifest uses only `tools` and `skills`.
- Runtime: Node.js `>=22.18.0`, matching the audited Maoqiu repository engine.
- External runtime dependencies: none. `package-lock.json` records the empty dependency graph.
- Windows: source uses Node DNS, HTTP, and TLS APIs and has no native add-on or external CLI. Windows behavior was not tested on this Linux workbench.
- Archive: `service-connect.zip` places `plugin.json` at the archive root and is checked against the 8 MiB import cap.

See [COMPATIBILITY.md](COMPATIBILITY.md), [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md), and [TESTING.md](TESTING.md) for review and verification details.
