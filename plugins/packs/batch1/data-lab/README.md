# Data Lab 1.0.2

此版本保留 `chart_spec` 和标准 Skill，并通过发行版受审查的 `controlledBackend` 接入真实 Python 数据后端。导入、安装、启用、代码授信、目录授权和依赖就绪是不同状态；导入不会安装 Python 或联网下载依赖。

| 能力 | 原能力 | 当前宿主入口 | 权限与状态 |
| --- | --- | --- | --- |
| 内联图表规范 | 纯计算 SDK 工具 | `data_lab__chart_spec` | 无文件或网络权限 |
| CSV/TSV/JSON/Parquet/XLSX 查询、筛选、聚合、统计与连接 | 独立 DataLab | `data_lab__query_files` | 当前主体 readRoots；只读 SELECT；可显式授权后台 |
| JSON 与 SVG/PNG 图表 | 独立导出/渲染 | `data_lab__export_analysis` | readRoots + writeRoots；独占新建、真实哈希与可下载附件 |
| 现有表格/交付物协作 | Skill | `data_process`、`deliverable_create` | 复用现有工具及其权限 |
| 科学 FITS、任意 Python/UDF、超大数据 | 未实现 | 不注册 | 不宣称可用 |

在宿主外准备 Python 3.12+ 环境，并审查本包锁文件后安装：

```powershell
python -m venv C:\YourWorkspace\data-env
C:\YourWorkspace\data-env\Scripts\python.exe -m pip install --only-binary=:all: --require-hashes -r requirements.lock -r requirements-optional.lock
```

由所有者在插件配置中设置 `pythonExecutable` 为该解释器绝对路径；未设置时使用系统 Python。模型不能传入解释器、命令或任意程序。图表需要 optional 锁中的 vl-convert；纯查询不需要图表依赖。

示例：先向主聊授权专用测试目录，再发现并调用 `data_lab__query_files`：

```json
{"readRoot":0,"datasets":[{"name":"sales","path":"sales.csv"}],"sql":"SELECT team, SUM(units * price) AS revenue FROM sales GROUP BY team ORDER BY team"}
```

导出时另选 `writeRoot`、不存在的 `output: "analysis.json"`，以及可选 `chart: {"x":"team","y":"revenue","output":"analysis.png"}`。回执中的附件 ID 来自宿主实际登记，不是预期文件名。输入最多每文件 16 MiB、200000 行/256 列；模型只收到有界预览。导入快照位于宿主临时目录，不向只读源目录写入。SQL 在加载后封闭外部访问，禁止扩展自动安装、Python replacement scan、任意 UDF 与外部文件函数。

后台需所有者按当前摘要、项目、主体和具体工具执行 `grant_background`，并在 Goal/Automation 显式选择 `data_lab__query_files`；内部小毛球还需相同目录与插件授权。派生文件输出可在现有高自主 routineWrites 策略中运行；不会因此授予账号、网络或覆盖权限。停用、撤权、摘要改变或取消会中止调用；升级不继承旧摘要后台授权，回退不恢复撤销权限。

当前真实 Windows 验收：Node 22.22.3、Python 3.13，CSV 非平凡汇总、真实图像/JSON、附件下载、越界和外部 SQL 拒绝；真实 Worker 连续超过12步和后台内部小毛球用例见仓库 `test/v19-python-backends.test.mjs`、`test/v19-plugin-progress.test.mjs`。独立后端测试和历史 Linux 证据见 TEST_REPORT.md。没有 OS 级恶意代码隔离；需要可信专用根，不承诺抵御同一 OS 用户恶意并发换目录。停用/卸载/回退沿用插件管理器，独立环境由所有者管理。
