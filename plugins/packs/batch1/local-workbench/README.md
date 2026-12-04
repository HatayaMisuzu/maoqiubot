# 本机工作台 1.0.0

交付按模块划分，导入不会启动后端、安装依赖或取得终端/GUI 权限。

| 状态 | 模块 | 本批行为 |
| --- | --- | --- |
| A | `local_workbench__system_summary` | SDK v1 可运行；真实平台、CPU、内存、运行时长；不读取用户名/主机名/文件/进程/网络配置 |
| B | 标准 `local-workbench` Skill | 复用宿主 `desktop_windows_list`、`local_files_open/reveal` 和既有 Agent |
| C | `src/process-manager.mjs` | 显式授权目录和固定命令配方；异步任务句柄、限量日志、退出码、超时、取消进程树、释放及恢复回执 |
| C | `src/windows-uia.py` | 独立 UIA worker 源码；授权 PID/动作、可见窗口与控件树、聚焦/关闭、控件点击/文字、PNG 控件截图；Windows 实机未测 |

安装预览：ZIP 的 `plugin.json` 在根；宿主需 Node >=22.18、hostApi=1。后续导入审查后只启用 A 与 Skill，本次没有安装到生产宿主。`requires` 未冒充外部依赖管理。

独立后端示例（不通过 SDK 注册）：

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

终端、GUI 各自创建独立权限域；终端实例不会读取 GUI 授权。UIA worker 的 `grants` 必须由未来可信宿主桥提供，不能直接接受模型自己声明授权。每次 stdin 只处理一条 <=64 KiB JSON，非 Windows/无交互桌面/未装依赖明确拒绝。窗口操作需动作与 PID 双重授权；不提权、不操作锁屏/UAC、不读取密码控件、不挂全局键盘钩子。

可选 Windows 安装：由用户明确选择独立 Python 3.12 x64 虚拟环境，执行 `python -m pip install --require-hashes -r requirements-windows.lock`；本次未安装，不随 ZIP 捆绑。

未实现能力：持久 PTY/交互终端与会话恢复、Windows app 启动及凭据代理、全局可见桌面鼠标键盘、截图附件登记；不注册占位工具。恢复只返回真实历史回执；重启前 running 标记 `unavailable-after-restart`，不会附着任意 PID。UIA 窗口控件下标会随界面变化，真实集成必须刷新 tree 后再定位，当前不承诺跨请求稳定控件标识。

测试 `node --test tests/local.test.mjs`。测试目录位于当前 workspace 的 `.test-local`，运行结束清理每次实例。详见 TEST_REPORT.md、COMPATIBILITY.md、DEPENDENCIES.md。
