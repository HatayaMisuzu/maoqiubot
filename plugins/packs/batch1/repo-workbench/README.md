# 仓库与工程工作台 1.0.0

| 状态 | 模块 | 实际交付 |
| --- | --- | --- |
| A | `repo_workbench__diff_summary` | 对调用者提供的 unified diff 统计文件/新增/删除/二进制标记；不读取工作区或运行 Git |
| B | `repo-workbench` Skill、`config/github-mcp.example.json` | 沿宿主已有 GitHub MCP 只读工具与真实发现/授权流程；不启动第二套 MCP |
| A / C | `src/git-backend.mjs` | status/diff/log/branches/remotes已由受控宿主实际调用；写入、clone/fetch/push与worktree仍为独立后端，不自动开放 |
| C | `src/github-api.mjs` | 官方固定 GitHub REST API：Issue/PR 读取/创建/编辑、CI runs/jobs、Release 查询；要求独立凭据桥，未接宿主 |

ZIP 可导入子集是 A + B；C 源码不被 `index.mjs` 导入或注册成工具。导入不会安装依赖、运行 Git/API、配置凭据或修改宿主。需要 Node >=22.18、hostApi=1。

C Git 后端示例：

```js
import { GitWorkbench } from './src/git-backend.mjs';
const git = new GitWorkbench({
  root: '/absolute/isolated-workspace',
  repositories: ['/absolute/isolated-workspace/project'],
  localRemotes: ['/absolute/isolated-workspace/test.git']
});
const receipt = await git.status('/absolute/isolated-workspace/project');
await git.close();
```

所有本地仓库、远端、worktree 均须位于显式授权根。固定方法不接受任意 Git 参数、shell、强推、reset、分支覆盖或远端 URL。所有写方法另需 `confirmed: true`。只支持操作员创建并信任的普通本地测试仓库；网络 Git 协议全部关闭。仓库外文件/链接、危险执行/重写/凭据配置、已有 hooks 直接拒绝，不替用户执行或静默略过原有工程检查。Git 输出带真实退出码；错误可带 receipt。脏 worktree 不强制删除；close 回收子进程和空 hooks 隔离目录，但不删除提交、分支或 worktree 用户数据。

开发会话的安全证据记录了 Git 公告，但本次从 OSV 和 GitHub Advisory API 均未能重新取回该公告；Ubuntu 包回补也未核实。Git C 适配器只在自行创建的可信临时仓库中测试，不能作为处理不可信外来仓库的生产能力。详见 DEPENDENCIES.md 和 `evidence/security-recheck-2026-12-04.json`。

GitHub C 适配器仅访问 `https://api.github.com/repos/<明确授权的owner/repo>/...`。外部调用者必须提供只在内存中持有的 `tokenProvider`，不能从插件配置或内部数据库读凭据；凭据桥可接收 `{ signal }`，应在取消/关闭时终止凭据获取。关闭时适配器会取消凭据获取和在途 HTTP 请求。POST/PATCH 要显式确认，不自动重试，不跟随重定向，不自动 merge 或发布 Release。结果最多256 KiB，保留 HTTP status/requestId，剥离注入凭据。`testOrigin` 仅允许127.0.0.1 HTTP，用于协议测试；不得将其当生产宿主网络授权服务。

SDK 缺口：项目目录/仓库授权、远端授权、凭据代理、终端和长任务生命周期服务。未实现：Git HTTPS/SSH 远端操作、受保护分支策略接入、CI 重定向日志下载、GitLab/Gitea、任意仓库 worktree 接管。没有占位工具或虚构远端回执。

测试：`node --test tests/repo.test.mjs`。审计复跑 8 项全部通过，包括关闭时取消凭据等待及 Git 进程组。测试只生成 fixture 文本，在临时 Git 仓库提交并推送到同目录本地 bare 仓库；没有对源码仓库提交/推送或访问真实远端写 API。详见 TEST_REPORT.md。

## v19 受控宿主接入（1.0.2）

实际工具：`repository_read`，另有 `backend_status`。

按当前主体授权目录调用 GitWorkbench 的 status/diff/log/branches/remotes。只读；拒绝危险 Git 配置、真实 hooks 及涉及受保护文件的 diff；不推送。

安装、启用、当前摘要授信、文件根授权、网络授权与依赖就绪分别判断。新增能力不会继承旧摘要权限。`controlledBackend` 仅接受与当前发行版审查字节完全一致的包；旧宿主会明确拒绝不支持的字段。停用/撤权即时停止后续执行，升级或回退均需现有宿主流程核对摘要。

验证入口：仓库 `node --test test/v19-node-backends.test.mjs`（真实隔离宿主+真实后端；模型决策为 fixture，外部账户不使用生产凭据）。
