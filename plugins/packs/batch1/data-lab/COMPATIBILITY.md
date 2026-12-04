# 兼容矩阵

| 组合 | 验证/限制 |
| --- | --- |
| MaoQiu3331b32 / hostApi1 | A+B真实隔离宿主导入及生命周期见HOST_ACCEPTANCE.json |
| Node24.22.1 Linux x64 | A已独立测试 |
| Node22.18+ Windows x64 | SDK理论兼容，未实机 |
| Python3.12.3 Linux x64 / DuckDB2.0.1 | C真实CSV/JSON/Parquet/XLSX、SQL、拒绝、取消、释放已测 |
| XLSX输入形状 | 最多200,001行、256列且不超过2,000,000个矩阵单元格；稀疏超大矩阵拒绝 |
| Python3.12+ Windows x64 | 官方wheel可用性见证据，未实机；Python根目录路径/文件竞争限制需实机复核 |
| Polars2.2.0 | 可选真实空值计算已测，不开放任意Python/UDF |
| vl-convert1.9.0.post1 / Vega-Lite6.4 | 可选真实SVG和PNG渲染已测，仅简单内联声明 |
| XLSX公式/多sheet/宏 | 首sheet缓存值，无公式计算；宏/外链拒绝，多sheet选择未实现 |
| 科学FITS/复杂模型/大结果附件/长期任务 | 未实现或宿主缺桥，未注册假工具 |
| 卸载 | A/B由宿主撤销；C由context manager释放内存连接/临时快照；独立venv由操作者管理，不由插件删除 |
