# Extension Hub

Extension Hub finds public MCP Registry records and GitHub repositories, checks caller-supplied metadata against Maoqiu SDK v1, and provides a standard Skill for a reviewable discovery workflow. It does not clone, download, execute, install, activate, or grant trust to candidate code.

## Delivery status

- **A — SDK v1 usable subset:** `candidate_check` is a pure metadata checker. `mcp_registry_search` and `github_repository_search` make bounded, read-only requests to two fixed public API origins. These three tools are registered through the real SDK v1 `registerTool` contract. Network searches require the host's `network.public` capability and run only in foreground calls.
- **B — existing host workflow:** `skills/extension-discovery/SKILL.md` guides standard Skill, MCP, and declarative HTTP discovery and review. It refers to host tools such as `skill_list`, `plugin_list`, `plugin_scaffold`, `plugin_validate`, `plugin_source_read`, and `plugin_review` that exist in the audited Maoqiu host.
- **C — host gap:** the plugin SDK exposes no plugin-management API or cross-plugin tool invocation. The package cannot read installed extension state, search Skill sources through the host, compare installed versions, create drafts, or obtain source files itself. The Skill can request existing host tools during a model turn, but this package cannot call them programmatically. Approval, installation, activation, rollback, and trust remain host operations.

The checker always returns `review-required`. It reports only metadata supplied by its caller. A provided license name, digest, update timestamp, or advisory list is not independently verified; absent information stays unknown. Registry status is not a code-safety statement.

## Install and test

The ZIP root contains `plugin.json`. The package has no runtime npm dependencies and uses Node's built-in `fetch` and `AbortSignal`. Importing it does not run installation scripts.

```sh
npm test
npm run check
npm run test:live
```

`npm test` exercises the pure checker, actual plugin registration/disposal, and cancellation. `npm run test:live` contacts the public MCP Registry and GitHub APIs. Network rate limits or outages fail the live tests; no local fake response is used for connectivity claims.

## Network and data handling

Search tools send the query text to the named public service. Requests use fixed HTTPS API origins, reject redirects, use no credential, have a 10 second timeout, cap response bodies at 1 MiB, and return at most 10 metadata records. They do not contact server endpoints listed by the registry. GitHub may rate-limit unauthenticated searches. Queries must not contain private account or project information.

Search results and candidate metadata are untrusted external data. Review exact source, version, license text, dependency tree, platform support, update history, advisories, requested tools, data access, and network destinations before using the host's existing installation workflow. Search metadata cannot prove that a candidate is safe.

## Compatibility matrix

| Target | Status |
| --- | --- |
| Maoqiu plugin `hostApi: 1` | Direct import of this package's SDK v1 subset |
| Node.js 22+ host runtime | Uses built-in ESM, `fetch`, Web Streams, `AbortSignal.any` and `AbortSignal.timeout`; no native modules |
| Windows x64, macOS, Linux | No platform-specific code; not separately tested on Windows |
| MCP Registry public API | Live read search tested on 2026-12-04; no credentials or candidate endpoint calls |
| GitHub public REST search | Live unauthenticated read search tested on 2026-12-04; subject to rate limit |
| DSH / Pi native extensions | Not claimed; use the standard Skill or write a separately reviewed adapter |

## Upstream review (2026-12-04)

- `modelcontextprotocol/registry`: public GitHub API reported an unarchived repository pushed 2026-12-03. The repository metadata returned `NOASSERTION` for its license, so this package does not redistribute its source. The live `/v0/servers` endpoint returned records for a read-only query. A public repository check does not audit the deployed service or all listed servers.
- `agentskills/agentskills`: public GitHub API reported an unarchived repository pushed 2026-11-04 with Apache-2.0 metadata. This package authors its own Skill and links to the specification; it does not bundle upstream code.
- GitHub REST API is used as an unauthenticated public metadata service, not a library dependency. Public advisory coverage was not independently checked for candidate repositories.
- No third-party runtime dependency is installed or redistributed, so there is no third-party package CVE inventory to report. Live service security and repository security advisories still need review at the time a candidate is selected.

Public metadata references: <https://api.github.com/repos/modelcontextprotocol/registry>, <https://api.github.com/repos/agentskills/agentskills>, <https://registry.modelcontextprotocol.io/v0/servers>.

## Third-party notices and license

The package source and authored Skill are licensed under MIT; see [LICENSE](LICENSE). The package links to public APIs and the Agent Skills specification but includes no upstream implementation code. The MCP Registry repository currently reports no SPDX license identifier (`NOASSERTION`); do not infer a license for its source from the service being publicly reachable.

## Locked dependency note

`package-lock.json` is committed. It locks only this private package metadata and contains zero npm packages. Do not add candidate packages as dependencies of the Hub. Any future dependency requires maintenance, vulnerability, Windows, license, and redistribution review before inclusion.

## v19 受控宿主接入（1.0.1）

实际工具：`既有 candidate_check / mcp_registry_search / github_repository_search`，另有 `backend_status`。

现有3个 SDK 工具已经真实读取固定官方 Registry / GitHub；不重复注册搜索器。backend_status 说明发现及既有 plugin 审查安装流程。候选元数据不授予执行权。

安装、启用、当前摘要授信、文件根授权、网络授权与依赖就绪分别判断。新增能力不会继承旧摘要权限。`controlledBackend` 仅接受与当前发行版审查字节完全一致的包；旧宿主会明确拒绝不支持的字段。停用/撤权即时停止后续执行，升级或回退均需现有宿主流程核对摘要。

验证入口：仓库 `node --test test/v19-node-backends.test.mjs`（真实隔离宿主+真实后端；模型决策为 fixture，外部账户不使用生产凭据）。
