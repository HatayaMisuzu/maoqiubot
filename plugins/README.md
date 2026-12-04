# 插件与 Skill

## MCP 服务

所有者在主聊「设置 → 插件与 Skill」打开连接卡片，选择「设置连接」，按需填写项目 ID。保存后点「测试并发现工具」，勾选所需工具并保存，再点「启用」。已授权工具可在卡片中测试调用，浏览器的管理页测试入口仅提供导航。停用或卸载配置会撤回工具；恢复备份后须重新启用连接。

| 连接 | 配置与可用范围 |
| --- | --- |
| Playwright MCP | 使用工作台锁定的 `@playwright/mcp` 0.0.86。填写允许访问的公网 HTTPS 站点来源，如 `https://example.org`。可用导航、页面快照、滚动、标签和 PNG 截图。点击和填写需确认，表单提交须另外配置允许提交的站点。依赖匹配的 Chromium 或 Windows 系统 Edge。 [Microsoft Playwright MCP](https://github.com/microsoft/playwright-mcp) |
| GitHub MCP | 在工作台启动环境中配置 `MAOQIU_MCP_KEY_GITHUB`，连接界面只填变量名。使用只读 PAT，并逐行列出可访问的 `owner/repo`。工具可读取这些仓库的文件、提交、Issue 和 PR。 [GitHub 官方 MCP](https://github.com/github/github-mcp-server) |
| Context7 MCP | 查询库标识和文档。工具入参限库名或标识、简短技术问题及可选语言。用启动环境的 `MAOQIU_MCP_KEY_CONTEXT7` 提供服务凭据，界面只填变量名。 [Context7 配置文档](https://context7.com/docs/resources/all-clients) |
| 自配 MCP | 「添加 MCP 服务」支持公网 HTTPS Streamable HTTP 或受信本机 stdio。Windows 的 stdio 需要本机 `.exe` 绝对路径，程序沿用工作台的本机权限。默认由所有者确认调用。 |

源码环境如需下载匹配的 Chromium，在 `npm.cmd ci` 后运行 `node .\node_modules\@playwright\mcp\node_modules\playwright\cli.js install chromium`。浏览器按 Bot、项目和话题隔离会话，沿授权站点的受控代理联网。本机文件、私网、任意脚本、上传和下载均在此适配范围之外。

发现工具后，可在「工具授权」中分别允许后台与小毛球调用。自配服务须逐项审查并勾选允许自动执行的只读工具。API 对应字段为 `allowBackground`、`allowSubbots`、`autoApproveReads` 和 `autoApproveReadTools`。自配服务声明的只读属性只用于筛选可审查项，所有者仍需了解服务和工具的行为。端点、项目或工具契约变化后须重新审查。浏览器会话不支持无人值守调用。

后台计划和目标须在 `allowedTools` 明确列出扩展工具 ID。小毛球还须获授该扩展、具体工具及相应资料共享权限，外部模型也须持有数据范围权限。授权后通过 `tool_catalog_search` 与 `tool_schema_read` 按需发现工具。网页、仓库和服务结果均按外部资料处理。MCP 与外部扩展沿用目录缓存、懒启动与空闲休眠。启动时设置 `MAOQIU_SAFE_PLUGINS=1` 可暂停全部外部扩展与 MCP。

用户提供的两批 SDK v1 扩展及逐包安装说明见[插件包目录](packs/README.md)。

## 本机文档工具

打开「插件与 Skill → 本机文档工具」查看检测版本和路径。Windows x64 可安装、归档卸载本工作台管理的 MarkItDown、ripgrep、Pandoc 副本，安装位置为 `<data>/document-tools`。MarkItDown 安装需要 Python 3.13 x64。读取只使用授权附件、交付物或资料目录，Pandoc 转换会登记新文件及来源。LibreOffice 由所有者安装，Office 转 PDF 适配尚未在本机实际渲染。安装命令、工具参数和回退方式见 [本机文档工具指南](document-tools/README.md)。

## 插件 SDK

插件目录根部放置 `plugin.json`。SDK v1 的类型见 [插件契约](../contracts/plugin.ts)。已有完整示例可导入 [Pi 纯计算工具包装](examples/pi-unit-conversion/)。

| 项目 | 行为 |
| --- | --- |
| 清单 | 填写 `id`、`name`、`version`、`hostApi: 1`、`description` 和 `capabilities`。可选字段含 `entry`、`skills`、`requires`、`configSchema` 和 `httpTools`。 |
| 代码入口 | ESM 导出 `activate(ctx)`，可选 `deactivate()`、`test(config,input,signal)`。Node 22 可直接加载可擦除语法的 TypeScript。扩展随包提供自己的文件，宿主导入时不会执行包管理器脚本。 |
| 工具 | `registerTool` 接受 JSON Schema、`risk` 和执行函数。调用名为 `plugin_id__tool_name`。用 `ctx.signal` 取消长任务。声明 `confirm` 的工具收到本机所有者显式批准后执行。 |
| 模型和事件 | `registerProvider` 可添加主聊文本模型。支持 `tool.finished`、`task.communication` 和 `task.delivery`，只发送事件 ID、范围标识和状态。单个扩展的监听错误会记录在扩展列表。 |
| 上下文与自动化扩展（可选） | 插件清单可按需声明 `summarizers`、`embeddings`、`retrievers`、`condition_checkers`、`event_adapters` 能力，并对应调用 `registerSummarizer`、`registerEmbeddingProvider`、`registerRetriever`、`registerConditionChecker`、`registerEventAdapter`。扩展仅接收当前已授权内容，不能绕过宿主记忆核验与安全边界；插件停用或卸载时会自动注销扩展并暂停依赖其条件检查器或事件适配器的自动计划，避免静默失效或越权执行。 |
| Skill | 符合 Agent Skills 的目录可直接导入，`name` 应与目录名一致。Pi 包可用 `package.json` 的 `pi.skills` 声明路径。支持按项目启用，按 ID 读取正文以及 `references/`、`assets/` 的文本。 [Agent Skills 规范](https://agentskills.io/specification) |
| 版本 | 本机目录、ZIP 或带完整 SHA 的 GitHub 源码进入待审查状态。审查来源、差异和权限后再启用。更新失败沿用旧版本。回滚须审查目标版本。 |

Skill 只提供模型可读取的文档，声明式 API 工具按清单定义的参数访问固定服务；非内置的可执行 JavaScript 扩展在独立的裁剪环境 Node 工作子进程中运行（实现崩溃/超时故障隔离与敏感环境变量剥离），但仍与工作台共享当前用户的操作系统文件与网络权限，**不等同于 OS 级安全沙箱**，因此仅用于所有者审查 SHA-256 摘要后的可信扩展。版本摘要变化后，代码执行和网络能力需要重新分别确认。静态检查只检查格式与语法，不代表代码安全。

在「主聊工具权限」打开生成扩展开关，再说「请草拟一个叫 metric-convert 的插件。提供只读工具，输入整数米数，输出厘米。先生成草稿」。批准生成后，在「插件与 Skill」查看源文件和能力，运行「静态验证」，审查并启用，再在主聊说「用新插件把 9 米换成厘米」。修改后用同一插件 ID 和新版本重复流程。可从审查页导出 ZIP；非 `web` 插件可在「测试」表单填写 JSON 参数直接调用 `test(config, input, signal)`。

静态验证检查清单、Schema、JS/TS 语法和 Skill 元数据。功能验证可在隔离工作台启用后，实际调用工具并核对记录。外部扩展停用、崩溃或挂死超时后，工作子进程及其子进程树会被回收并注销注册项。使用 `MAOQIU_SAFE_PLUGINS=1` 启动可暂停所有外部扩展。`MAOQIU_PLUGIN_KEY_*` 密钥环境变量仅在内置扩展与声明式业务 API 运行时读取，已从外部 JS 插件工作子进程、本机 Codex 主聊与连接器/工作 Bot 子进程环境中自动剥离。

## 声明式业务 API

在「添加声明式 API」填写清单。以下示例从环境变量读取认证，仅返回指定字段，分别映射白名单路径参数和查询参数。

```json
{
  "id": "inventory",
  "name": "库存查询",
  "version": "1.0.0",
  "hostApi": 1,
  "description": "按 SKU 查询自有库存 API",
  "capabilities": ["tools", "network.api"],
  "httpTools": [{
    "name": "lookup",
    "description": "读取指定 SKU 的库存",
    "endpoint": "https://inventory.example.com/v1",
    "method": "GET",
    "path": "/items/{sku}",
    "parameters": {
      "type": "object",
      "properties": {"sku": {"type": "string", "maxLength": 40}},
      "required": ["sku"],
      "additionalProperties": false
    },
    "keyEnv": "MAOQIU_PLUGIN_KEY_INVENTORY",
    "outputPath": ["stock"]
  }]
}
```

自建内网 API 可声明 `privateLan: true` 并填写实际私网地址。此选项只接受私网 DNS/IP，旧配置若指向公网服务会在请求时明确报错。迁移时关闭 `privateLan`，并为公网 API 使用 HTTPS。业务 API 无自动重定向。写方法需逐次确认。支持固定字段的 JSON 正文和 `Bearer` 认证。

## 上游接口边界

- Pi 扩展包装示例桥接 `registerTool` 、普通 JSON Schema、`execute` 和文本结果。带 Pi UI、事件、命令、会话、模型状态或依赖的扩展需要单独编写适配。 [Pi 扩展文档](https://github.com/earendil-works/pi/blob/faac585884ae2c013a6b1400f3e9e77f10b34bac/packages/coding-agent/docs/extensions.md)
- DSH 标准 Skill 可导入。运行时继续使用官方 ACP 连接器。Cordis 服务、profile、patch 与插件使用 DSH 自己的宿主。 [DSH 架构](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/docs/architecture.md)
