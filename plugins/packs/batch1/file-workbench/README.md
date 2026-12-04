# File Workbench / 文件与归档工作台

本包针对毛球 HEAD `3331b3257d2a99457f68184b6cbeac0baf7dc1e4`、SDK `hostApi:1` 制作。只生成安装包和隔离测试，不注册到生产宿主。

| 模块 | 状态 | 实际交付 |
| --- | --- | --- |
| `compare_manifests` | A | 对调用方传入的最多500项 SHA-256 清单做纯计算对比；不接触路径、磁盘、网络或进程 |
| `skills/file-workbench` | B | 标准 Skill，复用已有 `local_files_*` 工具；新增文件操作必须等待授权根服务桥接 |
| 显式根目录文件后端 | C | Python stdlib：文件树/元数据/清单/二进制SHA-256、重复项、字节等价对比、copy/move/rename预演与确认、ZIP压缩/安全解压、可恢复删除与恢复 |
| 宿主授权文件/附件桥接 | C，缺口 | SDK没有授权根目录服务、附件句柄和破坏性操作预演批准关联；后端没有注册成插件工具 |

直接导入根 `plugin.json` 或本包 ZIP 后，审查并信任代码摘要再启用。宿主自动注册清单中的 Skill，无需填写配置、无需安装 Python 才能使用 A/B。A 的实际完整调用名为 `file_workbench__compare_manifests`。导入不会执行 npm/pip 安装。

A 输入示例：

```json
{"before":[{"path":"report.csv","size":3,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}],"after":[]}
```

返回 `data.removed: ["report.csv"]`。`path` 只是比较键，绝不会当作磁盘路径打开。无路径授权的 A 工具不会读取输入路径，也不生成虚假附件 ID。JSON Schema 禁止额外属性、非法摘要及超量数组；运行函数检查取消与结果字节上限。

C 的可信本地调用示例（调用者必须提供真实已授权、由其控制且无恶意并发写入的目录）：

```python
import sys
sys.path.insert(0, "backend")
from file_workbench import FileWorkbench
with FileWorkbench("/absolute/authorized-test-directory") as files:
    print(files.hash("input.bin"))
    plan = files.preview([{"op":"copy", "source":"input.bin", "target":"copy.bin"}])
    # 向用户展示计划后，将对该 planId 的真实批准传入：
    receipt = files.execute_plan(plan["planId"], confirmed=True)
```

这里只演示批准的位置；不能把 `confirmed=True` 硬编码到后续宿主生产工具。C 不从宿主数据库、配置或内部 RPC 取得授权。现有 SDK 不提供文件授权，所以 C 不能通过启用本包直接调用。

只读诊断命令：

```sh
node backend/check-dependency.mjs python3
python3 -B backend/file_workbench.py --root /absolute/authorized-test-directory --action manifest
python3 -B backend/file_workbench.py --root /absolute/authorized-test-directory --action hash --path input.bin
```

`FileWorkbench(root, read_only=True)` 拒绝全部写操作。所有相对路径拒绝绝对路径、UNC、反斜线、`..`、ADS、Windows设备名、尾随点/空格、控制字符及私有恢复目录；每级拒绝符号链接、junction和可检测的reparse point，文件还拒绝硬链接及设备/FIFO。Windows实际行为另需实机验收。

批量计划保存在后端内存，5分钟有效、一次性、最多100个，每批最多100项；计划内容不能由执行参数替换。执行前重新核对源身份/哈希及目标冲突，写出使用独占创建，默认copy保留原件。move/rename是复制后核对并移除源，操作失败或中途取消可能留下已完成项，异常 `WorkbenchError.receipts` 返回真实结果；**整批不是事务**。取消后的计划不可重用，重新预演；无法覆盖已有文件。跨卷同根可行，元数据/ACL/稀疏文件语义不保证保留。

ZIP仅接受stored/deflate，无加密、链接、其他类型；不支持ZIP64、分卷、自解压前缀及每项平均超过512字节的中央目录元数据。先读标准ZIP footer约束条目数和中央目录大小，再让标准库解析条目，避免超量条目列表先被分配；解压目标必须是新目录。先核对全清单、大小、数量、膨胀比、大小写重复和路径前缀冲突，再逐块解压并检查实际大小。默认上限：单文件32 MiB、总展开64 MiB、1000项、比例200；不扫描全盘，不执行内容。错误/取消清除本次新建解压目录；原ZIP保留。压缩只接受明确选择的普通文件，不递归收集目录。

可恢复删除将字节及校验元数据持久化到授权根内 `.file-workbench-recovery/<recoveryId>/` 后移除原件；不是系统回收站。记录跨后端关闭保留，恢复校验内容且不覆盖已有原路径。当前只支持普通文件删除，目录删除/回收站集成未实现；操作者删除授权根或恢复记录会永久失去恢复能力。私有目录不进入一般扫描及普通文件API。

本地授权路径校验和串行实例锁不等于OS安全沙箱。后端要求调用者控制根目录，不能抵御恶意其他进程在检查与使用之间交换祖先目录/reparse point；跨进程破坏性源路径原子性需后续 Windows handle-relative 授权服务。对正常并发目标创建采用独占写出和预演重验；不允许把该 C 后端当作不受信用户的多租户文件服务器。关闭后清除计划并拒绝后续调用，不启动常驻进程/服务；成功写出的文件和恢复记录由所有者保留。

独立验证：从本包目录运行 `node --test tests/entry.test.mjs` 和 `PYTHONDONTWRITEBYTECODE=1 python3 -B tests/backend_test.py`。真实命令、结果、未验证项见 `TEST_REPORT.md`；兼容矩阵见 `COMPATIBILITY.md`，依赖/安全核查见 `DEPENDENCIES.md`。统一宿主隔离导入、重复安装、卸载由根工作区验收脚本补充。
