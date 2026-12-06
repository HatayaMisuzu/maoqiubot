---
name: data-analysis
description: 在毛球中用受控数据工具完成可复现的数据诊断、连接统计和 Vega-Lite 图表交付。
license: MIT
metadata:
  host-api: "1"
---

用 `tool_catalog_search` / `tool_schema_read` 确认当前工具。CSV/TSV/JSON 的基础筛选、分组、排序、汇总复用 `data_process`；读取文件沿授权 root 或附件路径，不将机器绝对路径伪装成授权句柄。

先明确每列语义、单位、主键、日期时区和缺失值规则；分析前核对行数、列类型、重复键、空值和异常。统计结论必须来自实际运算，报告样本量、清洗规则和计算方法。相关性不能直接解释为因果；回归和时间序列若未做诊断，清楚说明假设。

本包 A 工具 `data_lab__chart_spec` 从少量内联数据生成 Vega-Lite 6 JSON，支持 bar/line/point，不渲染图片。字段必须是标量类目或数值和有限数值，不使用外部 URL/表达式。保持单位、轴、缺失值和分组含义清晰；数据过大时先用获准工具真实汇总，不虚构压缩结果。

插件启用且依赖就绪后，用 `data_lab__query_files` 从授权目录读取 CSV/JSON/Parquet/XLSX 并执行单条只读 SELECT。需要文件成果时，用已授权的 `data_lab__export_analysis` 另存 JSON 和可选图表，使用宿主登记的实际附件回执。保存输入 SHA256、SQL 和引擎版本。

可用 `deliverable_create`/`deliverable_update` 整理成果，再用 `deliverable_verify` 核验。保留真实 sourceRefs 和版本回执。工具或依赖缺失时，交付可复现查询并说明执行状态。
