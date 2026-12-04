# 兼容矩阵

| 环境/接口 | 结果 |
| --- | --- |
| MaoQiu3331b32 / hostApi1 | 真实隔离宿主验收见HOST_ACCEPTANCE.json |
| Node24.22.1 / Linux x64 | A独立功能/取消/错误/限量/重复激活/释放已测 |
| Node22.18+ / Windows x64 | 契约支持，未实机 |
| 现有Web search/read/read_many、web_archive | Skill引用实际工具名/发现Schema；提供商端到端未测 |
| Playwright MCP0.0.86 | 仅navigate/snapshot/click/type/fill_form/press_key/tabs/take_screenshot |
| press_key | 仅PageUp/PageDown/Home/End/ArrowUp/ArrowDown；不能Enter提交 |
| 交互/写入 | 点击/填写须确认，POST导航限writeOrigin；不承诺任意表单可用 |
| evaluate/上传/下载/fullPage或任意输出路径 | 不在宿主白名单，禁止称已支持 |
| persistent/profileName | 实际字段存在，但持久会话键/profile目录没有按Bot/项目/话题自动隔离；恢复登录/Windows交互登录未测 |
| 后台自动化 | 任意外部插件工具和MCP不能称已打通后台 |
| 卸载 | 注销本包工具/Skill；原MCP配置/账号/profile由宿主管理，本包不修改 |
