# Storage & Recovery

This package provides a standard Skill, `storage_recovery__inventory`, `storage_recovery__local_backup`, and `storage_recovery__backend_status`. The current release-reviewed adapter applies real file scope, cancellation, and credential-reference checks while ordinary third-party SDK v1 code receives no arbitrary host access.

## Delivery status

- **A:** none. Importing the package does not expose a file, cloud, backup, or restore tool.
- **B:** standard `storage-recovery` Skill and a connection-planning example. These guide the host's existing permission, official connector, and automation workflows; the template is not an executable host configuration.
- **C:** `lib/storage.mjs` and `lib/process.mjs` implement an independently testable local rclone/restic adapter. The caller must supply reviewed executable paths, authorized roots, a revocable authorization callback, and an external credential callback. Those callbacks are adapter interfaces, not fictitious PluginContext APIs.

See [COMPATIBILITY.md](COMPATIBILITY.md) for each module's state and precise host gaps.

## Local backend

- rclone `lsjson`, `copy --dry-run` and nondeleting `copy`; no arbitrary rclone command or remote URL arguments.
- restic initialization, incremental backup, snapshot listing, `check --read-data`, and explicit-snapshot recovery.
- Content-only recovery uses official `restic dump` and checks every output's SHA-256 and length against the original backup receipt. It writes to a new authorized directory and intentionally does not restore ownership, ACLs, timestamps, or empty directories.
- Full metadata recovery calls real `restic restore --verify`. The session's container rejected `lchown`, so that path returned a real CLI failure. Any partial newly created destination is removed before the error is returned; cleanup failure is surfaced alongside the restore failure. It is implemented but not successfully validated in this environment.

Copies preserve destination-only files and verify every copied source item against its pre-copy byte count and streaming SHA-256 manifest before returning `verifiedFiles`. No `sync`, `move`, delete, purge, forget, prune, unlock, repository cleanup, or independent scheduler is implemented. No CLI command uses a shell. Subprocesses have bounded output, a 60-second timeout, an AbortSignal and termination/reaping. Provider diagnostics are not retained, because they may contain private paths or account data.

The local adapter deliberately rejects symlinks, special files, common credential directories/files, browser profile directories, and direct database files. It does not create database snapshots and does not replace Maoqiu's existing consistent `scripts/backup.ts`. Approved host backup archives can be transferred as artifacts; copying an active SQLite database directly is refused. Rejected paths are not silently skipped, so a backup cannot report success while silently dropping those files.

## Run the independent tests

Prepare official separately reviewed CLIs at `<batch-workspace>/.tools/rclone` and `.tools/restic`, or set `RCLONE_TEST_BIN` and `RESTIC_TEST_BIN` to reviewed absolute paths. The test tools are not in the ZIP and importing this package never installs them. Exact tested versions and verified checksums are in [DEPENDENCIES.md](DEPENDENCIES.md).

```sh
npm test
npm run check
```

All fixtures are created under this package's `.test-work/` directory and removed afterward. Tests do not use the system temporary directory or cloud accounts. The default test suite fails clearly if an external CLI is missing. It does not substitute fake CLI output.

## Credential, scope, and recovery limits

The test password is synthetic fixture data, not a real account credential. The backend accepts a secret only through the supplied `passwordProvider`, passes it to restic through a stripped child environment, and never returns it in receipts or includes it in argv. No credential is stored in this source package or its reports.

Every operation calls the provided authorization callback again. Aborted operations do not start a child; in-flight cancellation terminates the child. The controlled host adapter rechecks current file roots and plugin/principal authorization. Production cloud accounts remain unconfigured and cloud synchronization is not exposed.

The caller must retain the original backup receipt to use content-only recovery. Snapshot ID, source-root scope, destination scope, path validation, byte count and hash are checked. Recovery refuses an existing destination, and a mismatch removes only the newly created recovery directory and reports failure. File-content recovery has a 16 MiB per-file, 64 MiB total, and 1000-file budget. This is a small local adapter, not an unrestricted storage service or OS sandbox; callers must own the workspace exclusively while an operation runs.

Cloud listings/transfers, S3/Drive/OneDrive/WebDAV authentication, production automation, retention deletion, and complete metadata restore are not validated. The historical [TEST_REPORT.md](TEST_REPORT.md) records the original Linux run and failed metadata-restore attempt; the v19 Windows host and isolated CLI reruns are described below.

## License and dependencies

This authored package is MIT licensed; [LICENSE](LICENSE). No npm runtime dependency, Python environment, native binary, runtime or model is bundled. rclone is MIT; restic is BSD-2-Clause. Exact-version license texts were inspected but those binaries are not redistributed. Read [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) before bundling any future external build.

## v19 受控宿主接入（1.0.3）

实际工具：`inventory / local_backup`，另有 `backend_status`。

授权目录 SHA-256 清单以及真实本地 rclone copy、restic init/backup/snapshots/check/restore_contents 已接入。CLI 必须由所有者单独安装配置；密钥仅引用 MAOQIU_PLUGIN_KEY_*，不返回秘密。递归读取在计算摘要或启动备份前拒绝硬链接，防止普通文件名借用授权根外内容；同时拒绝云端路径、凭据、活跃数据库、目录重叠和覆盖恢复。内容恢复不等于元数据恢复。本轮 Windows x64 已通过真实宿主聊天、隔离 rclone/restic 备份/增量/恢复及取消测试；生产云账户未使用。

安装、启用、当前摘要授信、文件根授权、网络授权与依赖就绪分别判断。新增能力不会继承旧摘要权限。`controlledBackend` 仅接受与当前发行版审查字节完全一致的包；旧宿主会明确拒绝不支持的字段。停用/撤权即时停止后续执行，升级或回退均需现有宿主流程核对摘要。

验证入口：仓库 `node --test test/v19-node-backends.test.mjs`（真实隔离宿主+真实后端；模型决策为 fixture，外部账户不使用生产凭据）。
