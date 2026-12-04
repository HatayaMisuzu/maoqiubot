# Compatibility and host gaps

Audited against Maoqiu `3331b3257d2a99457f68184b6cbeac0baf7dc1e4`, `contracts/plugin.ts`, `server/plugins/host.ts`, `server/plugins/manifest.ts`, `server/plugins/mcp.ts`, `server/chat/tools/plugins-skills.ts`, and `plugins/README.md`.

| Module | State | Boundary |
| --- | --- | --- |
| `candidate_check` | A | Uses only its JSON input and Maoqiu SDK v1 registration. It does not inspect the candidate package. |
| MCP Registry search | A | Public read-only request to a fixed API URL. It returns listing metadata and never connects to listed remotes. |
| GitHub repository search | A | Public unauthenticated search. It returns repository metadata only; it does not fetch source or advisories. |
| Extension discovery Skill | B | Standard Skill. It guides use of the host's existing discovery and plugin review tools when available. |
| Installed tool and Skill state lookup | C | No plugin-management query or cross-plugin invocation exists in `PluginContext`; ask existing host tools from the active turn. |
| Compatibility of actual files, dependency tree, advisories, and source digest | C | Requires fetching/reading candidate content and host installation review APIs. Supplied fields are not proof. |
| Draft, validate, activate, disable, rollback | C | Existing host tools own these actions; the extension plugin cannot invoke them. |

Host details confirmed in source: plugin tools are registered under an ID namespace and need declared capabilities; `network.public` is an explicit capability. The manifest supports `hostApi`, `skills`, `entry`, and `httpTools`. `plugin_list`, `skill_list`, `plugin_scaffold`, `plugin_validate`, `plugin_source_read`, `plugin_review`, `plugin_activate`, and `plugin_switch` are implemented in the audited host tool module. This package does not replicate or invoke that management layer.
