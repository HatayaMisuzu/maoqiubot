# 小毛球 Bot 工作台 (Xiaomaoqiu Workbench)

Windows 个人桌面工作台（Electron 桌面壳 + Node 22 HTTP/SSE/WS 服务端 + 原生连接器）。

## 常用入口

- 运行、检查、测试与打包脚本见 [package.json](package.json)（`npm run desktop`、`npm run local`、`npm run check`、`npm run check:unused`、`npm run check:invariants`、`npm test`、`npm run test:e2e`、`npm run package:desktop`）。
- 仓库自动化不变量检查见 [scripts/check-repo-invariants.mjs](scripts/check-repo-invariants.mjs)。
- 本机文档工具安装说明见 [plugins/document-tools/README.md](plugins/document-tools/README.md)。
- 第三方开源许可证声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 托管工作

在「插件与 Skill」的默认库暂存并启用「任务与计划中心」及「模型资源中心」。先登记已授权的工作模型，再录入事项的目标、限制和验收条件。可以手动派发，或授权工作台在空闲时派发。启用自动交接后，工作台可在原运行结束并完成回执核对后选用备用资源；也可在事项中手动选择接手者。

自动验收优先用已配置的客观规则。需要语义审阅时，在授权表单填写个人或项目范围内的工作 API 组合 ID，并为该模型开启交付物共享。审阅受现有渠道用量与权限限制。已安装的受控插件升级时，在默认库暂存并审查新版本；后台预授权随代码版本绑定，请在审查后核对新版本所需的工具授权。
