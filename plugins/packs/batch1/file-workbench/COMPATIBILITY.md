# 兼容矩阵

| 能力/环境 | Linux x64 本次环境 | Windows x64 | macOS |
| --- | --- | --- | --- |
| A SDK v1清单对比，Node >=22.18 | Node24.22.1真实执行通过；宿主隔离导入见统一报告 | 接口兼容，未实机测试 | 接口兼容，未实机测试 |
| B 标准SKILL.md | 宿主规范frontmatter；导入见统一报告 | 同SDK v1，工具需按宿主授权启用；未实机 | 同SDK v1，未实机 |
| C Python >=3.12 | CPython3.12.3：真实文件、ZIP、恢复、CLI测试通过 | Path.is_junction/lstat reparse标志和路径别名拒绝实现；NTFS junction/reparse/ACL/长路径/中文路径/恢复实机未测 | stdlib接口预期兼容；未实机 |
| C Linux符号链接/硬链接/FIFO拒绝 | 真实创建后测试通过 | 设备与reparse实际拒绝需实机；不能套用Linux结果 | 符号链接/硬链接实际行为未测 |
| C hostile跨进程路径交换 | 不支持安全隔离；需可信专用根 | 不支持安全隔离，需宿主handle-relative文件服务 | 不支持安全隔离 |
| 系统回收站、目录可恢复删除、完整元数据复制 | 未实现；提供普通文件私有恢复方案 | 未实现 | 未实现 |
| 宿主附件/授权根/文件操作注册 | SDK缺口，C未接入 | SDK缺口，C未接入 | SDK缺口，C未接入 |

不会安装 MCP filesystem、Python环境或原生依赖；没有持久全盘索引、远端同步、备份服务或文档解析。每包独立：A/B仅需宿主，C测试需显式准备Python。当前系统解释器不是生产部署认证，安全更新责任与真实查询结果见依赖说明。
