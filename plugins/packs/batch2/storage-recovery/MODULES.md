# 模块状态与未完成范围

| 模块 | 状态 | 本包实际交付 |
| --- | --- | --- |
| rclone/restic 工作流、云账户连接计划 | B | Skill 与 review worksheet；不是可直接执行的云配置 |
| 本地清单、copy 预演、增量复制、校验 | C | 真实官方 rclone CLI 测试；默认不删除目标文件 |
| 加密快照、增量 backup、快照读取、完整性校验 | C | 真实官方 restic CLI 与临时仓库测试 |
| 指定快照文件内容恢复 | C | restic dump + 原始回执 SHA-256/长度核验，目标必须是新目录；真实验证 |
| 完整元数据恢复 | C | restic restore --verify 适配；本环境 lchown 被 OS 拒绝，成功未验证 |
| 云端清单、上传下载、Google Drive/OneDrive/S3/WebDAV | B | 官方连接器/CLI 配置指引；无授权云账户，未实连，也不注册云工具 |
| 版本保留、定期报告 | B | 交宿主自动化；未实现 forget/prune 等删除操作 |
| 目录授权、凭据、后台进程/撤销 | C 缺口 | 独立适配回调；尚无宿主桥接 |

A 子集为空。不备份活动 SQLite，不代替 `scripts/backup.ts`，复制不等于备份。云端与完整元数据恢复的生产验收未完成。
