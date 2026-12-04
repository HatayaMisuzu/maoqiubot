# Web & Research 1.0.0

本包主要是复用毛球现有能力的研究 Skill。基线 `3331b32`，`hostApi: 1`。没有网络权限声明，不启动浏览器，不安装 MCP，不改变 Web 插件 ID。

| 模块 | 状态 | 实际能力 |
| --- | --- | --- |
| query_plan | A | 纯输入生成多域候选检索式，含排除词/日期/PDF过滤建议；不搜索 |
| source_table | A | 纯输入来源元数据去重/标签，保留每条原URL和实际获取时间；不取正文、不验证事实 |
| web-research Skill | B | 多轮查询、交叉核实、分页快照整理、来源记录、实际读取来源归档 |
| browser.example.json | B | 与真实 MCP Profile 对应的非持久说明性配置；authorize=false、tools=[]，需用户在现有UI发现和授权工具 |
| 上传/下载、任意页面脚本、登录UI桥、通用工具调用 | 未交付（宿主缺口） | 没有C后端，不计为已交付模块；见 Skill references/host-gaps.md |

导入 `web-research-1.0.0.zip` 或本目录后先静态验证、审查摘要并信任本版 JS。此任务只在隔离宿主测试，未安装到生产。Skill由清单注册，入口不重复注册。没有虚构 requires 插件依赖；Web/MCP 的配置由既有插件页面管理，宿主导入不会安装依赖。

先在现有UI确认 Web 已启用并配置 Brave 或 SearXNG；Playwright/Context7 按需启用、发现并授权。Playwright允许来源必须是获准公网 origins，实际白名单8工具见兼容矩阵。示例文件不是可自动启用的插件配置。Skill先读取工具目录/Schema，因此不会把示例字段当作远端MCP实际参数。

独立测试：从本包目录运行 `node --test tests/research.test.mjs`。统一真实宿主验收见根工作区 `test/v19-node-backends.test.mjs` 及 `test/v19-followup.test.mjs`。本包轻量处理不需要外部库；实际取证复用宿主Web配置并分别诊断搜索/读页。联网搜索、完整浏览器/登录恢复和表单真实提交尚未在测试站执行，未宣称通过。

`query_plan` 的操作符是候选式，提供商可能忽略。`source_table`只移除fragment与已知跟踪字段；保留其他查询值、路径大小写和http/https差异。去重不是内容相同或可信判断。输出超 `maxResultBytes` 时明确错误，需缩小输入。

## v19 受控宿主接入（1.0.2）

实际工具：`archive_sources`，另有 `backend_status`。

搜索和读页复用 web__search / web__read；backend_status 展示真实 readReady/searchReady。source_table 整理后由 archive_sources 保存本轮真实来源记录及附件，输入来源 ID 必须来自宿主 Web 回执。

安装、启用、当前摘要授信、文件根授权、网络授权与依赖就绪分别判断。新增能力不会继承旧摘要权限。`controlledBackend` 仅接受与当前发行版审查字节完全一致的包；旧宿主会明确拒绝不支持的字段。停用/撤权即时停止后续执行，升级或回退均需现有宿主流程核对摘要。

验证入口：仓库 `node --test test/v19-node-backends.test.mjs`（真实隔离宿主+真实后端；模型决策为 fixture，外部账户不使用生产凭据）。
