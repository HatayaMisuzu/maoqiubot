# 小毛球 Bot 工作台 (Xiaomaoqiu Workbench)

Windows 个人桌面工作台（Electron 桌面壳 + Node 22 HTTP/SSE/WS 服务端 + 原生连接器）。

## 常用入口

- 运行、检查、测试与打包脚本见 [package.json](package.json)（`npm run desktop`、`npm run local`、`npm run check`、`npm run check:unused`、`npm run check:invariants`、`npm test`、`npm run test:e2e`、`npm run package:desktop`）。
- 仓库自动化不变量检查见 [scripts/check-repo-invariants.mjs](scripts/check-repo-invariants.mjs)。
- 本机文档工具安装说明见 [plugins/document-tools/README.md](plugins/document-tools/README.md)。
- 第三方开源许可证声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
