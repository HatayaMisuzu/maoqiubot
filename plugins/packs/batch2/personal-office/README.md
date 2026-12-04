# Personal Office (`personal-office`)

Personal Office exposes reviewed account-scoped fixed GET reads, local mail drafts, and calendar conflict checks through the controlled host adapter. Actual send/delete/cloud writes remain unavailable.

## Delivery status

- **B — importable SDK v1 Skill:** use separately authorized official Gmail, Microsoft Graph, Google Calendar, task, contact, or note connectors already configured through MaoQiu's normal MCP flow. `config/accounts.example.json` is a review worksheet, not an executable MCP profile. No fabricated MCP command, URL, or tool name is included.
- **C — independent adapter backend:** `src/office.js` and `src/http-bridge.js` are testable outside MaoQiu. The current SDK has no OAuth callback, credential proxy, attachment service, or per-account authorization broker. These files are intentionally absent from the host registration path.
- **A:** none. The package has no host tools claiming full email, calendar, task, contact, or note connectivity.

The Skill describes mail search/read/draft/classification/send, calendar query/conflict review and changes, tasks, contacts, and notes. Actual service operations depend on the account's official connector and granted scopes. Read, query, and draft are the defaults. Sending, deleting, classifying on the server, editing meetings or inviting people, changing tasks/contacts, and writing notes each require separate authorization.

## Independent backend boundary

`createOfficeHub()` receives a trusted, already authenticated adapter for each account. It never accepts a password or token. Account IDs, allowed operations, lifecycle, and in-flight cancellation are separate. A write requires a fresh approval object tied to its account, operation, and a digest of the complete payload; its ID is consumed once even when the service later fails. This in-memory approval object is a local adapter contract, not an authorization that model text may mint. A future host must construct it only after a real approval.

The optional HTTP adapter calls one preauthorized fixed account route on an external authenticated bridge. It rejects URL credentials, follows no redirects, limits response bytes, and cancels on account revocation. It is not a universal HTTP proxy or an implementation of Gmail/Graph/IMAP/SMTP. The local tests run a real HTTP service that implements this narrow test contract; they do not demonstrate a third party provider connection.

Write uncertainty must be handled by inspecting the provider's real state before a retry. Aborting a send does not prove the provider never accepted it. Attachments and archival into MaoQiu remain unavailable until a host permission and attachment bridge exists. No background poller, scheduler, OAuth receiver, or mail trigger is created.

## Verification

```sh
npm ci --ignore-scripts --offline
npm test
```

See [test-results.txt](test-results.txt) for commands and actual results. The suite covers real loopback account routes, default denial, exact write approval and receipt, revocation of an in-flight HTTP request, secret error redaction, adapter close cleanup, and calendar conflicts with explicit timezone offsets. No real mail was sent and no account was logged in.

## Upstream options

Prefer provider official APIs or connectors. Optional future IMAP/SMTP workers should use vetted ImapFlow/Nodemailer releases rather than reimplementing those protocols. [UPSTREAM_REVIEW.md](UPSTREAM_REVIEW.md) records the versions, maintenance evidence, current public advisories, licenses, and platform limits checked on 2026-12-04. No third party package is installed or redistributed here.

## v19 受控宿主接入（0.1.1）

实际工具：`account_query / draft_mail / calendar_conflicts`，另有 `backend_status`。

账户只读查询复用所有者 httpOperations 中固定声明式 GET，按 accountId+operation 隔离并校验 payload Schema。草稿及冲突检查可本地运行；真实发送/云端变更不可用，OAuth/IMAP 尚未实现。

安装、启用、当前摘要授信、文件根授权、网络授权与依赖就绪分别判断。新增能力不会继承旧摘要权限。`controlledBackend` 仅接受与当前发行版审查字节完全一致的包；旧宿主会明确拒绝不支持的字段。停用/撤权即时停止后续执行，升级或回退均需现有宿主流程核对摘要。

验证入口：仓库 `node --test test/v19-node-backends.test.mjs`（真实隔离宿主+真实后端；模型决策为 fixture，外部账户不使用生产凭据）。

### 当前宿主配置示例（需要所有者审查）

```json
{
  "httpOperations": [
    {
      "accountId": "work",
      "operation": "mail.read",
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
