# 本机工作台 1.0.0

交付按模块划分，导入不会启动后端、安装依赖或取得终端/GUI 权限。

| 状态 | 模块 | 本批行为 |
| --- | --- | --- |
| A | `local_workbench__system_summary` | SDK v1 可运行；真实平台、CPU、内存、运行时长；不读取用户名/主机名/文件/进程/网络配置 |
| B | 标准 `local-workbench` Skill | 复用宿主 `desktop_windows_list`、`local_files_open/reveal` 和既有 Agent |
| A / C | `src/process-manager.mjs` | 显式授权目录和固定命令配方；异步任务句柄、限量日志、退出码、超时、取消进程树、释放及恢复回执 |
| A / C | `src/windows-uia.py` | windows/tree/focus/close/click/type_text已接入前台受控工具；独立截图仍未开放。固定PID+启动FILETIME+action；Windows自建窗口实测通过 |

安装预览：ZIP 的 `plugin.json` 在根；宿主需 Node >=22.18、hostApi=1。后续导入审查后只启用 A 与 Skill，本次没有安装到生产宿主。`requires` 未冒充外部依赖管理。

固定配方后端独立示例（宿主入口为 process_check/run_recipe）：

```js
import { ProcessManager } from './src/process-manager.mjs';
const jobs = new ProcessManager({
  roots: ['/absolute/authorized-workspace'],
  recipes: { version: { executable: '/absolute/node', args: ['--version'], cwd: '/absolute/authorized-workspace' } }
});
const task = await jobs.start('version');
const receipt = await jobs.wait(task.id);
const log = jobs.tail(task.id);
await jobs.close();
```

`recipes` 由操作者在可信边界外批准，执行时不能追加任意参数、改变 cwd 或传入环境。固定配方本身可能具有任意 OS 权限；本后端是授权适配源码，绝非安全沙箱。SDK 的 `authorizedDestinations` 是外发授权，不是文件/命令授权，故后端没有使用它。

终端、GUI 各自创建独立权限域；终端实例不会读取 GUI 授权。UIA worker 的 `grants` 由当前受审查宿主适配器从所有者配置构建，不能接受模型自报权限；同时核对PID启动FILETIME，拒绝PID复用。每次 stdin 只处理一条 <=64 KiB JSON，非 Windows/无交互桌面/未装依赖明确拒绝。窗口操作需动作与 PID 双重授权；不提权、不操作锁屏/UAC、不读取密码控件、不挂全局键盘钩子。

可选 Windows 安装：由用户明确选择独立 Python 3.12 x64 虚拟环境，执行 `python -m pip install --require-hashes -r requirements-windows.lock`；本轮已在隔离build/v19-uia-env按哈希锁成功安装并在Python3.13/Windows x64验证；不随ZIP捆绑。

未实现能力：持久 PTY/交互终端与会话恢复、Windows app 启动及凭据代理、全局可见桌面鼠标键盘、截图附件登记；不注册占位工具。恢复只返回真实历史回执；重启前 running 标记 `unavailable-after-restart`，不会附着任意 PID。UIA 窗口控件下标会随界面变化，真实集成必须刷新 tree 后再定位，当前不承诺跨请求稳定控件标识。

测试 `node --test tests/local.test.mjs`。测试目录位于当前 workspace 的 `.test-local`，运行结束清理每次实例。详见 TEST_REPORT.md、COMPATIBILITY.md、DEPENDENCIES.md。

## v19 受控宿主接入（1.0.2）

实际工具：`process_check / run_recipe / uia_operation`，另有 `backend_status`。

真实进程启动、查询、停止使用 ProcessManager；固定 Node 诊断可运行，所有者固定配方仍需前台批准。此处机器指工作台服务器。GUI可继续复用既有desktop/connector；uia_operation现支持前台受控窗口读取与字面填写，仅操作工作台服务器自身交互桌面。

取消、超时及宿主关闭共享同一进程树停止操作，保留首次原因，等待真实进程退出后才返回结束。停止失败经 wait/close 返回，仍运行的句柄不会被当成已结束或释放；恢复条件后可以明确重试回收。

安装、启用、当前摘要授信、文件根授权、网络授权与依赖就绪分别判断。新增能力不会继承旧摘要权限。`controlledBackend` 仅接受与当前发行版审查字节完全一致的包；旧宿主会明确拒绝不支持的字段。停用/撤权即时停止后续执行，升级或回退均需现有宿主流程核对摘要。

验证入口：仓库 `node --test test/v19-node-backends.test.mjs`（真实隔离宿主+真实后端；模型决策为 fixture，外部账户不使用生产凭据）。

### 前台 UIA 的一次所有者配置

先启用工作台 `desktop` 策略，再为当前插件配置 `uia`。仅配置自己同意操作的进程，启动身份可由所有者通过该进程 `StartTime.ToUniversalTime().ToFileTimeUtc().ToString()` 获取；不要使用已退出进程的旧PID。

```json
{"uia":{"pythonPath":"C:/approved-uia-env/Scripts/python.exe","targets":[{"pid":1234,"creationTime":"134408000000000000"}],"actions":["windows","tree","type_text"]}}
```

示例值必须替换为真实已授权测试进程；`uia_operation` 不接收PID/权限参数。后台不可用，密码控件不可读写，跨PID窗口与PID复用均拒绝。不会截图整个桌面。可选Python依赖安装仍需所有者明确选择，运行时不自动下载。
