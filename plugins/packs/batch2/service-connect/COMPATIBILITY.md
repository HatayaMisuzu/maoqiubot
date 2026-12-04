# Compatibility matrix

| Component | Compatibility | Evidence / limit |
| --- | --- | --- |
| Maoqiu Plugin SDK | `hostApi: 1` | Audited against read-only source at commit `3331b3257d2a99457f68184b6cbeac0baf7dc1e4`; manifest and plugin entry use the checked contract. |
| Host `httpTools` | Supported subset only | `contracts/plugin.ts` defines fixed endpoint, method, path/query/body maps, output path, key environment reference, timeout, byte cap, and `privateLan`. `server/plugins/api-tool.ts` validates and invokes these fields. This package emits no live HTTP tool and does not bypass host checks. |
| MCP connections | Existing host configuration | `server/plugins/mcp.ts` supports owner-configured HTTP and stdio profiles plus GitHub, Context7, and browser presets. Discovery, tool grants, enablement, and owner authorization remain host operations. |
| Node.js | `>=22.18.0` | Matches the repository's `engines.node`. Package tests ran on Node `v24.22.1`. |
| Windows | Source-compatible by API choice; not verified | No OS-specific path, native module, or external process. No Windows machine test was available. |
| External dependencies | None | Runtime uses Node built-ins only. `npm audit` is inapplicable to an empty dependency graph; no third-party package is bundled. |
| Public API connectivity | Not verified | No external endpoint was authorized for this test run. Local loopback tests verify only bounded request and cancellation behavior. |

## Host capability gaps

SDK v1 does not expose a general network authorization callback, authorized DNS/TLS diagnostic service, credential broker, webhook listener, or async process manager. The standalone C adapter therefore is not registered. A future host bridge must preserve exact URL/method/port authorization, DNS address pinning, redirect rejection, cancellation, output limits, secret isolation, and grant revocation.
