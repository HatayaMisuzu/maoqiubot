# Data Lab 1.0.0

| 模块 | 状态 | 实际能力 |
| --- | --- | --- |
| chart_spec | A | 纯输入小数据生成内联 Vega-Lite6声明，无文件/网络/表达式执行 |
| data-analysis Skill | B | 复用data_process与现有deliverable流程，定义可复现分析和交付工作流 |
| src/backend.py / DataLab | C | 真实DuckDB内存表、CSV/TSV/JSON/Parquet/XLSX导入、诊断、SQL连接/去重/条件透视/统计/回归/窗口时间序列、限量结果与显式确认JSON导出 |
| Polars / render_chart | C 可选 | 已导入结果的DataFrame空值诊断，受限内联Vega-Lite静态SVG/PNG真实渲染 |
| 宿主文件/附件/长任务桥 | C 未接入 | 不注册SQL/Python/文件工具，不返回虚假附件ID；等待受控句柄、任务与交付登记接口 |

安装包只包含源码、Skill、测试、锁和说明，不带Python环境、DuckDB原生库或模型。`plugin.json`根部，hostApi1；A仅Node内置可直接导入。SDK没有本地目录授权服务；C的explicit root仅为独立测试工作区约束，不等同于毛球授权。

在本包外创建Python3.12+虚拟环境，人工审查锁后运行（Windows用venv/Scripts/python.exe）：

```sh
python3 -m venv /absolute/authorized/workspace/data-venv
/absolute/authorized/workspace/data-venv/bin/python -m pip install --require-hashes --only-binary=:all: -r requirements.lock
# 可选，按需准备；不与插件导入绑定
/absolute/authorized/workspace/data-venv/bin/python -m pip install --require-hashes --only-binary=:all: -r requirements-optional.lock
```

独立使用示例（Python从src加入导入路径；实际文件位于明确的测试根）：

```python
from backend import DataLab
with DataLab('/absolute/authorized/test-directory') as lab:
    lab.load('sales', 'sales.csv')
    # 所有数据集必须在首次query/diagnose之前导入
    report = lab.query('SELECT region, sum(amount) AS total FROM sales GROUP BY region')
    lab.export_json(report, 'analysis.json', confirmed=True)
```

每个结果附输入SHA256、原始SQL与引擎版本。query只允许一个SELECT，主查询前关闭external_access并锁配置，禁止扩展自动安装/加载、Python replacement scan和任意UDF；无shell或Python执行接口。仅内存数据库，128MB内存、禁磁盘溢出、2个引擎线程。单会话按顺序调用；取消线程仅调用DuckDB interrupt。每文件16MiB、最多200000行/256列；结果最多1000行/512KiB，显式truncated，不伪称完整结果。SQL超时/取消后连接可复用。

输入先验证路径/链接/硬链接/Windows危险路径，再在root中建立临时快照；导入结束删除快照，close回收目录与连接。DuckDB导入和XLSX逐行转换响应取消；XLSX还限制解压64MiB、2,000,000个矩阵单元格，避免稀疏尺寸声明触发大规模空单元格展开。不要把该Python路径检查称为OS沙箱；对恶意同用户进程的竞争替换未提供内核级隔离。root必须是专用可信工作区。XLSX读首个sheet，data_only读取公式缓存，不计算公式，不执行宏；外部关系/宏和膨胀超限拒绝。类型按DuckDB自动推断，诊断后应核对单位/日期；复杂嵌套值和Decimal/日期结果序列化为可解释文本，不宣称完整科学数据类型保真。

图表渲染只允许简单bar/line/point和内联有限标量，不允许外部URL、表达式、变换或任意Vega程序；静态渲染器不是SDK工具。科学栈/FITS/复杂模型不在默认包。

测试：`node --test tests/chart.test.mjs`；工作区运行Python命令见TEST_REPORT.md。统一真实宿主验收由HOST_ACCEPTANCE.json记录。Windows、超大数据、生产授权句柄与长期任务分页未验证；跨平台仅依据官方wheel可用性列兼容，不冒称实测。
