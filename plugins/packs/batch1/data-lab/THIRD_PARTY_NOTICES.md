# 第三方声明

本ZIP分发原创适配源码/Skill/测试，MIT（LICENSE）；不分发毛球、CPython、DuckDB、Polars、Vega-Lite或Python依赖二进制/源码。下列包在外部测试环境通过官方分发安装。

| 包/参考 | 精确版本 | 许可证/说明 |
| --- | --- | --- |
| DuckDB | 2.0.1 | MIT，https://github.com/duckdb/duckdb/blob/main/LICENSE |
| openpyxl | 3.1.5 | MIT，https://openpyxl.readthedocs.io/ |
| et_xmlfile | 2.0.0 | MIT，PyPI元数据与wheel许可 |
| Polars + runtime32 | 2.2.0 | MIT；部分组件版权由上游列示，https://github.com/pola-rs/polars |
| vl-convert-python | 1.9.0.post1 | BSD-3-Clause，内部包含Vega/Vega-Lite/Deno等组件，若再分发需保留wheel完整许可证/第三方声明 |
| Vega-Lite | renderer内置6.4 | BSD-3-Clause，https://github.com/vega/vega-lite/blob/main/LICENSE |
| CPython | 环境3.12.3 | PSF-2.0等，未捆绑 |

本包只输出Vega-Lite声明、SVG/PNG，不引入浏览器运行时。若将来再分发上述组件，必须复核并保留其LICENSE/NOTICE，不可用本包MIT覆盖其义务。原始官方元数据和哈希见upstream-evidence.json及锁文件。
