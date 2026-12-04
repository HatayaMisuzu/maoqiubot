---
name: data-analysis
description: 在毛球中规划可复现的数据诊断、连接统计和 Vega-Lite 图表交付；区分现有 data_process、内联图表工具与尚待桥接的 DuckDB/Polars 后端。
license: MIT
metadata:
  compatibility: MaoQiu hostApi 1; DuckDB file backend is standalone class C, not an installed host tool.
---

用 `tool_catalog_search` / `tool_schema_read` 确认当前工具。CSV/TSV/JSON 的基础筛选、分组、排序、汇总复用 `data_process`；读取文件沿授权 root 或附件路径，不将机器绝对路径伪装成授权句柄。

先明确每列语义、单位、主键、日期时区和缺失值规则；分析前核对行数、列类型、重复键、空值和异常。统计结论必须来自实际运算，报告样本量、清洗规则和计算方法。相关性不能直接解释为因果；回归和时间序列若未做诊断，清楚说明假设。

本包 A 工具 `data_lab__chart_spec` 从少量内联数据生成 Vega-Lite 6 JSON，支持 bar/line/point，不渲染图片。字段必须是标量类目或数值和有限数值，不使用外部 URL/表达式。保持单位、轴、缺失值和分组含义清晰；数据过大时先用获准工具真实汇总，不虚构压缩结果。

C 后端只可在明确授权的独立工作区运行，详见本包 README（宿主当前不能通过 Skill 自动运行 Python）。它导入 CSV/JSON/Parquet/XLSX 后关闭外部访问，查询仅一个 SELECT，支持 DuckDB 的连接、去重、条件聚合透视、描述统计、corr/regr 和窗口计算。每项结果保留输入 SHA256、精确 SQL 和引擎版本。Polars 与静态图表渲染是可选依赖，不能因此运行任意 Python/UDF、安装 SQL 扩展或读取额外文件。

输出结构化结果/图表声明后，沿现有 `deliverable_create`/`deliverable_update` 归档并用 `deliverable_verify` 核验；保存真实 sourceRefs 和版本回执。C 的本地路径/哈希并非宿主附件 ID。SQL 后端、长任务、分页附件和渲染若缺桥接，说明不可用并交付可复现查询，不宣称已运行。
