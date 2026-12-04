# Storage & Recovery

This package provides a standard Skill and reviewable connection plan for rclone transfers and restic snapshots, plus a separately tested local CLI backend. It registers **no native tool** because Maoqiu SDK v1 has no file-scope authorization, credential proxy, asynchronous process manager, or background authorization bridge.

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

Every operation calls the provided authorization callback again. Aborted operations do not start a child; in-flight cancellation terminates the child. No real host permission bridge exists, so production account and directory authorization remain unresolved and no tools are exposed.

The caller must retain the original backup receipt to use content-only recovery. Snapshot ID, source-root scope, destination scope, path validation, byte count and hash are checked. Recovery refuses an existing destination, and a mismatch removes only the newly created recovery directory and reports failure. File-content recovery has a 16 MiB per-file, 64 MiB total, and 1000-file budget. This is a small local adapter, not an unrestricted storage service or OS sandbox; callers must own the workspace exclusively while an operation runs.

Cloud listings/transfers, S3/Drive/OneDrive/WebDAV authentication, production automation, retention deletion, Windows execution, and complete metadata restore are not validated. See [TEST_REPORT.md](TEST_REPORT.md) for real test results and the failed metadata-restore attempt.

## License and dependencies

This authored package is MIT licensed; [LICENSE](LICENSE). No npm runtime dependency, Python environment, native binary, runtime or model is bundled. rclone is MIT; restic is BSD-2-Clause. Exact-version license texts were inspected but those binaries are not redistributed. Read [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) before bundling any future external build.
