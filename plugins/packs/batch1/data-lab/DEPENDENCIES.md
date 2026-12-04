# 依赖与锁定

核心：DuckDB2.0.1(MIT)、openpyxl3.1.5(MIT)、et_xmlfile2.0.0(MIT)。可选：Polars2.2.0及polars-runtime-32 2.2.0(MIT)、vl-convert-python1.9.0.post1(BSD-3-Clause，内含组件另有许可证)。Python测试3.12.3，Node24.22.1；宿主最低Node22.18.0。

requirements.lock与requirements-optional.lock分开，精确版本及官方PyPI各分发文件SHA256；用`--require-hashes --only-binary=:all:`，不隐式构建原生库、不运行未经审查源码安装脚本。锁支持平台已有wheel，包不再分发wheel/环境。`.deps/data-lab`仅本次外部测试环境，ZIP中无原生大库。宿主导入不会执行pip。

upstream-evidence.json保存本次官方GitHub维护状态（archived/最近推送/许可证）、PyPI上传时间/Windows wheel/许可证/已报告漏洞和OSV批查询原始结果。PyPI漏洞空数组仅表示该渠道未列出，不等于安全认证；OSV不可达项明确未验证。使用本机CPython3.12.3属于测试基线，生产应采用受维护且已修补运行时，未替用户升级。

API核查：以已装2.0.1的实际extract_statements、StatementType.SELECT、interrupt、lock_configuration、enable_external_access和python_enable_replacements执行结果为准；限制由实际文件/网络读取拒绝测试验证。Vega-Lite声明v6，静态renderer中选已内置的6.4；不是联网获取最新版。

升级需重新核对官方漏洞、wheel、许可和SQL限制，并重跑受限查询/取消/渲染测试。

本次独立OSV复核于2026-12-04T06:34:30Z成功取得HTTP 200；6个锁定PyPI版本的querybatch结果均为空，原始请求和响应见`evidence/audit-osv-2026-12-04.json`。PyPI漏洞字段和OSV的空结果只是该时点数据源没有匹配记录，不构成依赖安全认证。
