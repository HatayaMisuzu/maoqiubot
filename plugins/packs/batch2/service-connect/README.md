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

## v19 受控宿主接入（1.0.1）

实际工具：`connection_read`，另有 `backend_status`。

OpenAPI 转换仍只产生待审查草稿；所有者配置 connections 后，通过固定声明式 GET 调用真实服务。方法、地址、路径、参数、密钥引用与 SSRF 使用现有宿主边界。

安装、启用、当前摘要授信、文件根授权、网络授权与依赖就绪分别判断。新增能力不会继承旧摘要权限。`controlledBackend` 仅接受与当前发行版审查字节完全一致的包；旧宿主会明确拒绝不支持的字段。停用/撤权即时停止后续执行，升级或回退均需现有宿主流程核对摘要。

验证入口：仓库 `node --test test/v19-node-backends.test.mjs`（真实隔离宿主+真实后端；模型决策为 fixture，外部账户不使用生产凭据）。

### 当前宿主配置示例（需要所有者审查）

```json
{
  "connections": [
    {
      "id": "approved_read",
      "httpTool": {
        "name": "reviewed_read",
        "description": "Owner reviewed GET",
        "parameters": {
          "type": "object",
          "additionalProperties": false,
          "properties": {}
        },
        "endpoint": "https://approved.example.invalid",
        "method": "GET",
        "path": "/read"
      }
    }
  ]
}
```

示例地址不是真实服务。替换为已获授权的固定端点后，通过现有插件configure界面/API确认网络配置；模型调用只能选择已配置ID及声明参数。局域网服务需明确privateLan，loopback与云元数据继续被宿主SSRF策略拒绝。真实发送/DELETE不在此入口内。
